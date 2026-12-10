import type { StagehandLogger } from "../../logger.js";
import { quotedStrings, redactDeep } from "./args.js";
import {
  buildView,
  describeCandidate,
  exactNameMatches,
  nearbyTwins,
  scoreCandidates,
  type OutlineNode,
  type ViewKind,
} from "./tree.js";
import {
  choiceAnswer,
  noulAnswer,
  DecisionRequestError,
  type Decide,
  type DecisionAnswer,
  type DecisionQuestion,
  type DecisionResponse,
  type JsonValue,
} from "./client.js";

export type TraceEntry = Record<string, JsonValue>;

export type Snapshot = {
  tree: string;
  xpathMap: Record<string, string>;
  nodes: OutlineNode[];
};

export type AskContext = {
  decide: Decide;
  instruction: string;
  trace: TraceEntry[];
  threshold: number;
  logger: StagehandLogger;
  ensureTimeRemaining: () => void;
  domHints?: Map<string, string>;
  prepare?: (candidates: OutlineNode[]) => Promise<void>;
  redact?: (text: string) => string;
};

export type Pick = {
  picked?: OutlineNode;
  accepted: boolean;
  best: number;
  none: number;
  choice: string;
  ranked: Array<{ id: string; p: number }>;
  via: "shortcut" | "decisions";
};

export type TargetResult = {
  target?: OutlineNode;
  reason: string;
  ranked: Array<{ id: string; p: number }>;
  credible: boolean;
  none: number;
};

export const NONE = "none_match";
/** Above this, nothing offered fits. The prompt locator on main uses the same line, untuned. */
export const NO_MATCH = 0.5;
const NONE_VETO = 0.9;
const SHARD_SIZE = 254;
const FINALISTS_PER_SHARD = 3;
const SHARD_CHAR_BUDGET = 60_000;
const MAX_SHARDS = 8;
const PRUNE_ABOVE = 40;
const PRUNE_KEEP = 30;
const CREDIBLE_TOP = 0.5;
const SURE_ENOUGH = 0.5;
const NONE_CERTAIN = 0.1;
const CLEAR_LEADER = 0.6;
const LEADER_RATIO = 2.5;

export async function ask(
  ctx: AskContext,
  node: string,
  state: JsonValue,
  questions: Record<string, DecisionQuestion>,
): Promise<DecisionResponse> {
  ctx.ensureTimeRemaining();
  if (ctx.redact) {
    state = redactDeep(state, ctx.redact);
    questions = redactDeep(questions, ctx.redact);
  }
  const settled: Record<string, DecisionAnswer> = {};
  const open: Record<string, DecisionQuestion> = {};
  for (const [key, question] of Object.entries(questions)) {
    const options = question.type === "choice" ? Object.keys(question.criteria) : undefined;
    if (options?.length === 0) throw new DecisionRequestError(`Question "${key}" has no options`);
    if (options?.length === 1) {
      const only = options[0]!;
      settled[key] = { type: "choice", choice: only, probabilities: { [only]: 1 }, confidence: 1 };
    } else open[key] = question;
  }
  const asked =
    Object.keys(open).length > 0
      ? await ctx.decide(state, open)
      : { model: "", answers: {}, usage: { inputTokens: 0, outputTokens: 0 }, durationMs: 0 };
  const response = { ...asked, answers: { ...settled, ...asked.answers } };
  ctx.trace.push({
    node,
    ms: response.durationMs,
    questions: Object.keys(questions).length,
    inputTokens: response.usage.inputTokens,
    distributions: Object.values(response.answers).filter(
      (answer) => answer.type === "choice" && Object.keys(answer.probabilities).length > 1,
    ).length,
  });
  return response;
}

/** The yes/no asked next to a pick: the choice says which option, this says whether any fits. */
export function matchQuestion(
  question: JsonValue,
  options: Record<string, JsonValue>,
): DecisionQuestion {
  return {
    type: "noul",
    instructions: { question: "Does at least one of these options fit?", asked: question, options },
  };
}

/** How sure the model is that nothing offered fits. */
export function noMatch(response: DecisionResponse, key = "match"): number {
  return round(1 - noulAnswer(response, key).noul);
}

export function annotate(trace: TraceEntry[], data: TraceEntry): void {
  const last = trace[trace.length - 1];
  if (last) Object.assign(last, data);
}

export async function pickTarget(
  ctx: AskContext,
  node: string,
  snap: Snapshot,
  kinds: ViewKind[],
  instructions: string,
  options: { filter?: (candidate: OutlineNode) => boolean; quotedTargets?: string[] } = {},
): Promise<TargetResult> {
  let reason = "no_candidates";
  let ranked: TargetResult["ranked"] = [];
  let doubted: string | undefined;
  let lastNone = 1;
  const seen = new Set<string>();
  const result = (pick: Pick | undefined): TargetResult => {
    const shortlist = pick?.ranked ?? ranked;
    return {
      ...(pick?.picked ? { target: pick.picked } : {}),
      reason: pick?.picked ? "" : (doubted ?? reason),
      ranked: shortlist,
      credible: (shortlist[0]?.p ?? 0) >= CREDIBLE_TOP,
      none: pick ? pick.none : lastNone,
    };
  };

  for (const kind of kinds) {
    const candidates = buildView(snap.nodes, kind).filter(options.filter ?? (() => true));
    const signature = candidates.map((candidate) => candidate.id).join(",");
    if (candidates.length === 0 || seen.has(signature)) continue;
    seen.add(signature);

    const quoted = options.quotedTargets ?? quotedStrings(ctx.instruction);
    if (quoted.length === 1) {
      const exact = exactNameMatches(candidates, quoted[0]!);
      if (exact.length === 1) {
        const confirm = await pickCandidate(
          ctx,
          `${node}:${kind}:exact_name`,
          snap,
          exact,
          instructions,
        );
        if (confirm.picked && confirm.accepted && confirm.none <= NO_MATCH) return result(confirm);
      }
    }
    await ctx.prepare?.(candidates);

    const attempts: OutlineNode[][] = [];
    if (candidates.length > PRUNE_ABOVE) {
      const scores = scoreCandidates(snap.nodes, candidates, ctx.instruction);
      const pruned = candidates
        .filter((candidate) => (scores.get(candidate.id) ?? 0) > 0)
        .sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0) || a.index - b.index)
        .slice(0, PRUNE_KEEP)
        .sort((a, b) => a.index - b.index);
      if (pruned.length > 0 && pruned.length < candidates.length) attempts.push(pruned);
    }
    attempts.push(candidates);

    for (const [index, attempt] of attempts.entries()) {
      const label = `${node}:${kind}${attempts.length > 1 && index === 0 ? ":pruned" : ""}`;
      const pick = await pickCandidate(ctx, label, snap, attempt, instructions, kind !== "broad");
      lastNone = pick.none;
      if (pick.ranked.length > 0) ranked = pick.ranked;
      if (pick.picked && pick.accepted) {
        if (pick.none <= NO_MATCH) return result(pick);
        // A pick the match answer doubts is not used; the next view may hold the real target.
        doubted ??= `doubted:${kind}:${pick.choice}@best=${pick.best},none=${pick.none}`;
        break;
      }
      reason = `${kind}:${pick.choice}@best=${pick.best},none=${pick.none}`;
      if (pick.picked && pick.none < NO_MATCH) return result(undefined);
    }
  }
  return result(undefined);
}

export async function pickCandidate(
  ctx: AskContext,
  node: string,
  snap: Snapshot,
  candidates: OutlineNode[],
  instructions: string,
  allowShards = true,
): Promise<Pick> {
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const describe = (option: OutlineNode) =>
    describeCandidate(snap.nodes, option, ctx.domHints?.get(option.id));
  const state = { instruction: ctx.instruction };
  const rejected = (choice: string): Pick => ({
    accepted: false,
    best: 0,
    none: 1,
    choice,
    ranked: [],
    via: "decisions",
  });

  let finalists = candidates;
  const shardSize = Math.max(2, Math.min(SHARD_SIZE, ctx.decide.maxChoices ?? Infinity));
  const shards = shardByBudget(
    candidates,
    (candidate) => JSON.stringify(describe(candidate)).length,
    shardSize,
  );
  if (shards.length > (allowShards ? MAX_SHARDS : 1)) {
    ctx.trace.push({
      node: `${node}:too_many`,
      ms: 0,
      options: candidates.length,
      shards: shards.length,
    });
    return rejected("too_many_candidates");
  }
  if (shards.length > 1) {
    const responses = await Promise.all(
      shards.map((shard, index) =>
        ask(ctx, `${node}:shard_${index}`, state, {
          shard: {
            type: "choice",
            instructions,
            criteria: Object.fromEntries(shard.map((option) => [option.id, describe(option)])),
          },
        }),
      ),
    );
    finalists = responses
      .flatMap((response) =>
        Object.entries(choiceAnswer(response, "shard").probabilities)
          .filter(([, probability]) => probability >= 0.02)
          .sort((a, b) => b[1] - a[1])
          .slice(0, FINALISTS_PER_SHARD),
      )
      .sort((a, b) => b[1] - a[1])
      .slice(0, shardSize)
      .map(([id]) => byId.get(id))
      .filter((candidate): candidate is OutlineNode => candidate !== undefined)
      .sort((a, b) => a.index - b.index);
    ctx.trace.push({
      node: `${node}:finalists`,
      ms: 0,
      options: candidates.length,
      shards: shards.length,
      finalists: finalists.length,
    });
    if (finalists.length === 0) return rejected(NONE);
  }

  const criteria = Object.fromEntries(finalists.map((option) => [option.id, describe(option)]));
  const single = finalists.length === 1;
  const response = await ask(ctx, node, state, {
    match: matchQuestion(instructions, criteria),
    best: single
      ? {
          type: "noul",
          instructions: {
            question: "Is this element a plausible target for the instruction?",
            element: describe(finalists[0]!),
          },
        }
      : {
          type: "choice",
          instructions: {
            question: instructions,
            note: "Pick the best available element even if the wording does not match exactly.",
          },
          criteria,
        },
  });

  const none = noMatch(response);
  // Read before the pick: a model may refuse to choose when nothing fits, and say so here.
  if (none > NONE_VETO && !("best" in response.answers)) {
    annotate(ctx.trace, { options: finalists.length, none, accepted: false, refused: true });
    return { ...rejected(NONE), none };
  }
  let choice: string;
  let best: number;
  let ranked: Pick["ranked"];
  if (single) {
    choice = finalists[0]!.id;
    best = round(noulAnswer(response, "best").noul);
    ranked = [{ id: choice, p: best }];
  } else {
    const answer = choiceAnswer(response, "best");
    choice = answer.choice;
    best = round(answer.confidence);
    ranked = Object.entries(answer.probabilities)
      .filter(([id]) => byId.has(id))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([id, p]) => ({ id, p: round(p) }));
  }

  const leader = ranked[0]?.p ?? 0;
  const clearLeader = leader >= CLEAR_LEADER && leader >= LEADER_RATIO * (ranked[1]?.p ?? 0);
  let accepted =
    (best >= ctx.threshold && none <= NONE_VETO) ||
    (best >= SURE_ENOUGH && none <= NONE_CERTAIN && clearLeader);
  if (!accepted && none <= NO_MATCH && ranked.length > 1) {
    const [first, second] = ranked as [Pick["ranked"][number], Pick["ranked"][number]];
    const same = (id: string) => {
      const { occurrence: _occurrence, ...rest } = describe(byId.get(id)!);
      return JSON.stringify(rest);
    };
    const sameItem = nearbyTwins(snap.nodes, byId.get(first.id)!).some(
      (twin) => twin.id === second.id,
    );
    if (sameItem && first.p + second.p >= ctx.threshold && same(first.id) === same(second.id)) {
      accepted = true;
      choice = first.id;
    }
  }
  annotate(ctx.trace, {
    picked: byId.has(choice)
      ? (ctx.redact ?? ((text: string) => text))(JSON.stringify(describe(byId.get(choice)!)))
      : null,
    options: finalists.length,
    choice,
    best,
    none,
    accepted,
    runner_up: ranked[1] ? `${ranked[1].id}@${ranked[1].p}` : null,
    candidates: finalists
      .slice(0, 12)
      .map((option) =>
        (ctx.redact ?? ((text: string) => text))(
          JSON.stringify({ id: option.id, ...describe(option) }),
        ),
      ),
  });
  return { picked: byId.get(choice), accepted, best, none, choice, ranked, via: "decisions" };
}

function shardByBudget<T>(items: T[], size: (item: T) => number, limit: number): T[][] {
  const shards: T[][] = [];
  let current: T[] = [];
  let chars = 0;
  for (const item of items) {
    const cost = size(item) + 16;
    if (current.length > 0 && (current.length >= limit || chars + cost > SHARD_CHAR_BUDGET)) {
      shards.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars += cost;
  }
  if (current.length > 0) shards.push(current);
  return shards;
}

export function round(value: number): number {
  return Math.round(value * 100) / 100;
}
