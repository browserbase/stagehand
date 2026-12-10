# Decisions (experimental)

Resolves `act()`, `observe()` and `extract()` through small typed questions to a **decision
model** instead of one LLM call, and hands over to the existing LLM pipeline whenever the model is
not confident. A decision model answers "which of these options" (Choice) and "yes or no" (Noul)
with probabilities; it cannot generate text, and answers in roughly 100–300 ms for a few thousand
input tokens per request.

Opt-in twice. `experimentalDecisions` (the config below) is a create option next to
`decisionModel`, and only the methods of the `stagehand.experimentalDecisions` namespace use it:

```ts
const stagehand = await Stagehand.create({
  browser,
  model,
  decisionModel: { modelName: "typesafe-ai/jev-latest", apiKey },
  experimentalDecisions: {},
});

await stagehand.experimentalDecisions.act("click the sign in button");
await stagehand.experimentalDecisions.observe("find the search field");
await stagehand.experimentalDecisions.extract("the product", ProductSchema);

await stagehand.act("click the sign in button"); // the LLM pipeline, as always
```

Python: `experimental_decisions=` and `stagehand.experimental_decisions.act(...)`. Go:
`CreateOptions.ExperimentalDecisions`, `client.ExperimentalDecisions().Act(...)` and
`stagehand.ExperimentalDecisionsExtract[T](ctx, decisions, ...)`. Each method is its own RPC
(`stagehand.experimental_decisions_act` / `_observe` / `_extract`) with the params and result of
its plain counterpart; the controller hands the shared services decision-first drivers instead of
the language-model ones, and a namespace call without both options is an error. Evals send their tasks' calls to the namespace with
`EVAL_DECISIONS=1` and the other `EVAL_DECISIONS_*` switches in `packages/evals/initStagehand.ts`.

## Decision model

Every question goes to the model configured as `decisionModel`, through `Runtime.decide`: the same
request (`decision.request`), retries and validation prompt locators use. `client.ts` is the only
file that knows that contract. What it does on the way:

- **Text.** The pipeline writes instructions, criteria and state as JSON; the contract takes text,
  so they are serialised. A yes/no question's `true`/`false` criteria are folded into its
  instructions.
- **Probabilities.** The contract makes a choice's distribution optional. An answer with neither a
  distribution nor a confidence fails the ask, and so does a refused question; the act falls back.
- **Limits.** A request with more questions than the model declares (`limits.maxQuestions`) is split
  over the same state and merged, and candidate shards are capped at `limits.maxChoices`. A choice
  among one option is answered locally as certain and never sent (`ask()` in `pick.ts`).
- **Deadline.** Each ask gets 15 s, so a slow model hands over to the LLM instead of using up the
  call's budget.

Thresholds (0.7 accept, 0.1 match veto, …) were tuned on TypeSafe Jev with a none-of-the-above entry and carried over to the yes/no unchanged. Another model's
probabilities are not calibrated the same way: treat them as starting points and re-run the evals
per model (`EVAL_DECISION_MODEL=<provider>/<model>`).

## Nothing fits

Where a question offers a set of candidates (target, list group, tool, select option, text to
type, enum value), the choice only picks. Whether anything offered fits is a separate yes/no in the
same request, as the prompt locator on main does it: a yes/no always comes with a probability, and
it does not depend on how many options were listed. Category answers that are part of the question
(`not_an_action`, `key: other`, `toggle_state: unspecified`, …) stay options.

## Flow

| Step           | Who                                                           | Notes                                                                                                                                                                                                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Modifier check | code                                                          | `ctrl+a`, `shift+click` go straight to the LLM.                                                                                                                                                                                                                                                                                                          |
| Intent         | the decision model, 1 request, no snapshot                    | Action family, key, scroll scope, mouse button, checkbox end state, which quoted string is the text to type, whether a suggestion must be picked after typing. `click`/`select` and `click`/`double_click` splits are merged.                                                                                                                            |
| Arguments      | code, else argument-only LLM                                  | Quoted strings, `%variables%`, percentages and keys are parsed. Unquoted text comes from a tiny LLM call that must return text lifted from the instruction.                                                                                                                                                                                              |
| Candidates     | code                                                          | Role view per family, then every named element. Described with name, ancestors, heading, card/row text for twins, `n of m`, iframe flag, DOM attributes for nameless controls. Lists over 40 are first cut to the 30 sharing words with the instruction; one exact quoted-name match skips the decision model.                                           |
| Pick           | the decision model, 1 request (parallel shards on huge lists) | One exact quoted-name match is confirmed with a single small request instead of ranking the list. `best` picks among the candidates and `match`, a yes/no in the same request, says whether any of them fits (below 0.1 it vetoes). A pick `match` doubts (below 0.5) is not used, and the next tier is tried. Indistinguishable twins share their vote. |
| Act            | code                                                          | Same `Action` shape as the LLM path, so caching and replay are unchanged. Detached fill targets are re-picked once.                                                                                                                                                                                                                                      |
| Checks         | code                                                          | Fill read-back, native `<select>` `[selected]` flag, no-effect retry on a credible runner-up. `verify: "full"` adds a logged-only decision-model yes/no.                                                                                                                                                                                                 |
| No target      | the decision model, 1 request                                 | Page-state signals; access-denied / captcha fail fast. Otherwise the LLM gets the decision model's shortlist (with each item's card/row) before the whole tree.                                                                                                                                                                                          |

Steps that do not depend on each other overlap: the intent request needs no page, so it is asked
while `act()` waits for the DOM to settle (500 ms of network quiet, or `domSettleTimeoutMs` if that
comes first). With `tools: true` the page's tool list is read during that wait; snapshots, actions
and tool calls come after it, except with `targetReadiness` (below), where the first snapshot is
captured during the wait and a click, hover or fill can go ahead before it ends. An act that reads
the cache settles before the lookup, so only acts that skip it (no cache, caching off, a locator
scope) overlap. `observe()` asks its intent while the snapshot is captured. The per-act log reports
`durationMs` (pipeline) and `totalMs` (from the start of `act()`, settle included).

Also reused outside `act` inference: `cacheCheck.ts` asks one yes/no before a cached action is
replayed, so a selector that now resolves to a different control is re-inferred instead of clicked.

## Files

The decision model reaches the services through the driver contracts in
[`../drivers`](../drivers/README.md); nothing in `actService`, `observeService` or
`extractService` refers to this folder.

- `drivers.ts` — the adapters: act, observe and extract drivers, the extraction completion judge
  and the cached-action guard. The only file here the composition root imports.
- `config.ts` — `DecisionsConfig`.
- `act/` — the act pipeline.
  - `index.ts` — intent fan-out, WebMCP tool decision, dispatch to a family.
  - `families/` — `press`, `pointer`, `scroll`, `fill`, `select`, `drag`.
  - `readiness.ts` — target readiness and the pre-act guard.
  - `perform.ts` — performing the action, deterministic checks, the no-effect probe, no-target handling.
  - `choices.ts` — options that appear after an opening action.
  - `domHints.ts`, `page.ts`, `outcomes.ts`, `vocabulary.ts`, `types.ts`.
- `extract/` — pick-and-copy extraction.
  - `index.ts` — runs the plan and applies the completion gate.
  - `plan.ts` — the schema as scalar leaves and lists; `leaves.ts`, `lists.ts`, `groups.ts`,
    `values.ts`, `types.ts`.
- `observe.ts`, `extractCheck.ts`, `cacheCheck.ts` — observe, the completion yes/no, the cached-action check.
- `pick.ts` — tiers, pruning, shards, best/match acceptance.
- `tree.ts` — outline parsing, views, candidate descriptions, focus outline, page digest.
- `args.ts` — deterministic argument parsing and grounding.
- `tools.ts`, `toolAct.ts`, `pageState.ts` — WebMCP tool questions and invocation, page-state signals.
- `client.ts` — the question and answer types, and the adapter onto `Runtime.decide`.

## Configuration (`experimentalDecisions`)

`experimentalDecisions.observe()` answers "find all" exhaustively or hands it to the LLM (over 600
candidates; over 400 elements with no instruction), never truncated. `stagehand.act()` with a
config present only adds the per-act timing log, which is what eval baselines compare against.

| Field             | Default    | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actConfidence`   | `0.7`      | Minimum confidence to act on a node's answer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `verify`          | `"checks"` | `"checks"`: fill read-back + native-select flag. `"full"` adds a logged-only decision-model yes/no. `"off"`: none.                                                                                                                                                                                                                                                                                                                                                                                            |
| `llmFallback`     | `true`     | `false` fails the act when the decision model abstains: the fastest way to see what the decision model alone gets wrong.                                                                                                                                                                                                                                                                                                                                                                                      |
| `argumentLlm`     | `true`     | The argument-only LLM call for unquoted text. Independent of `llmFallback`; turn both off for an LLM-free run. The typed text is always the instruction's own characters, never the model's re-cased copy.                                                                                                                                                                                                                                                                                                    |
| `pageState`       | `true`     | Page-state request when the decision model leans toward "not on this page".                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `cacheCheck`      | `false`    | Before each cached action is replayed, one decision-model yes/no checks that its selector still points at a matching element; stale ones are re-inferred. Adds a snapshot per cached action, and a request when the selector still resolves in it.                                                                                                                                                                                                                                                            |
| `extract`         | `"pick"`   | How `experimentalDecisions.extract()` works. `"pick"`: the decision model picks the elements holding each scalar or list field's value and code copies their text; booleans and enums are judged directly; schemas the planner cannot map, unresolved required fields, or a failed completion gate send the whole extraction to the LLM. `"judge"`: the LLM extracts and the decision model's yes/no replaces only the completion LLM call. **Both send page or extracted content to the decision provider.** |
| `targetReadiness` | `false`    | Act as soon as the target is found and staying put, instead of waiting out the DOM-settle heuristic (see below). The settle wait bounds that early look, not the whole act: a pointer act whose target is covered or moving is then held up to 1.5 s more.                                                                                                                                                                                                                                                    |
| `tools`           | `false`    | Let `act()` invoke a WebMCP tool the page registered when the decision model is sure the tool is the request (see below). Sends tool names and descriptions to the decision provider, and for the two tools sharing most words with the instruction also their parameter names, descriptions, types and enum values.                                                                                                                                                                                          |
| `retryNoEffect`   | `false`    | Click the runner-up when an ambiguous click provably changed nothing. Off: effects the outline cannot show (aria-pressed, copy, play) look like "nothing". Never cached.                                                                                                                                                                                                                                                                                                                                      |
| `focusFallback`   | `false`    | On trees over 120K chars, show the LLM the decision model's shortlist first. Off: it found the target in a minority of firings and cost accuracy on ordinary pages.                                                                                                                                                                                                                                                                                                                                           |

## Target readiness (`targetReadiness: true`)

"Is the page loaded" is not something a snapshot can answer: on 30 sites sampled every 200 ms from
navigation start, the decision model rated a 1%-complete page as finished as the final one under four phrasings
(a half-loaded page reads as a smaller complete page). The settle heuristic (network quiet for
500 ms) is right far more often than DOMContentLoaded or the load event, and pays for it with a
median 1.2 s of waiting on a page that was already ≥ 90% there.

What an act needs is narrower and answerable: is the element it is about to use there, and is it
staying put. With this flag the first snapshot is captured while intent is asked and the pick runs
on it. Until the target is there and hittable the act keeps looking for as long as the settle wait
itself runs (a snapshot each round; the decision model is re-asked only when the candidates changed), so a target
that arrives late is acted on the moment it lands rather than at the end of the wait. Before going early, one in-page call on the picked element checks that the selector still
resolves to that node, that it is connected and enabled, that it sits in the same place two
animation frames later, and (for pointer actions) that a click at its centre would hit it rather
than an overlay. A fill that waited for its text from the argument-only LLM call repeats that check
before typing, and keeps looking if the field changed meanwhile. The settle wait is where polling
ends. Covers click / hover / double-click and fill; other families wait as before and discard that
first snapshot. Two-step widgets, with this flag or without, wait in the page for a visible option
after the opening action (capped at 400 ms) before the snapshot that looks for what appeared. After
a fill that went early, the snapshot that looks for the suggestion still waits for the settle wait
to finish: the fill goes early, the suggestion pick does not.

The same guard also runs right before every pointer act once the settle wait is over: the network
being quiet says nothing about what a click would hit, and a consent overlay that arrives after load
covers the target the pick found (BBC: 3 of 3 clicks landed on the overlay). While the target is
covered or moving the click is held, polling for up to 1.5 s, then proceeds regardless.

A page-level "settled" gate was tried on top of this (loading cues quiet twice plus a decision-model verdict
over cues and content; offline the most correct load signal measured, 2 premature exits in 40 sites
against 7 for network-quiet itself). Live it refused on exactly the pages readiness would have sped
up and bought no accuracy, so it was dropped: the objective is the least waiting at reasonable
accuracy, and the target guard already carries the accuracy.

Measured (1 trial per suite, Browserbase, against the settle wait alone): act 39/40 → 39/40,
breadth 37/40 → 38/40; 35 of 49 act-suite acts and 29 of 48 breadth acts went early. Caller-side
median of the decision-model-only acts on the act suite: 1001 → 737 ms. The breadth median says
little: it moved 889 → 1231 → 1379 ms across three same-day runs of near-identical code (1118 ms
before). Guard refusals on act: target not found (19), no selector (8), covered (2), selector
resolving to another node (1); on breadth: not found (5), another node (3).

## WebMCP tools (`tools: true`)

The page's tools are listed while `act()` waits for the DOM to settle, and the tool questions ride
in the intent request that every act already makes, so a page without tools adds no question and a
page with tools adds no round trip. Alongside "which tool" and "can any of these tools do it" a guard asks
whether the instruction names a control: when the decision model says it does (≥ 0.5), "click the
Add to cart button" takes the element path, even when `add_to_cart` exists. A tool is used only at
≥ 0.8 with "can any do it" ≥ 0.8.

Arguments are picked by the decision model as spans of the instruction (enums and booleans as choices) and accepted
only when every parameter, stated or not, is ≥ 0.8. The argument questions of the two tools whose
names and descriptions share most words with the instruction ride in the same request, so a
confident tool call is usually one request (~300 ms); another winner costs one more. Values that
are not spans (dates to normalise, lists, nested objects) go to an argument-only LLM call that sees
just that tool, with its input schema as the response format; when the schema alone shows the
likely tool will need it, that call starts alongside the decision-model request. Any doubt means the ordinary
act path continues from the intent it already has. Once a tool has been invoked the act is over,
success or error: it never also clicks through the UI. Tool acts are not cached.

Tool names, descriptions and input schemas are written by the page and reach the decision model,
and the argument LLM, as written, so a page can word them to attract selection. Enable `tools` only
for pages you trust.

```ts
// TypeScript SDK; Chrome needs its WebMCP features on, which localBrowser.launch() does.
const stagehand = await Stagehand.create({
  browser,
  model,
  decisionModel,
  experimentalDecisions: { tools: true },
});
await page.goto("https://browserbase.github.io/stagehand-eval-sites/sites/webmcp-test/");

await stagehand.experimentalDecisions.act("add 19 and 23 together");
// → { method: "webmcp", selector: "webmcp:calculateSum", arguments: ['{"a":19,"b":23}'] }
//   message: 'Invoked WebMCP tool calculateSum: {"a":19,"b":23,"sum":42}'   (one decision-model request, no LLM call)

await stagehand.experimentalDecisions.act("click the Calculate button");
// → names a control, so the ordinary element path runs
```

On 380 LLM-written requests over 166 tools harvested from six live sites: tool choice answered by
the decision model for 79% of requests at 99% precision; arguments filled by the decision model for 69% of calls at 98% precision.

## What leaves the process

Sent to the decision model: the instruction, candidate descriptions built from the accessibility outline
(names, nearby text, card/row text, DOM attributes of nameless controls), the page URL without
query string or fragment, a digest of the first visible content (page state), and — only with
their own opt-ins — extracted data (`extract`) and cached action descriptions (`cacheCheck`).
Resolved `%variable%` values of three or more characters are replaced by their placeholder in every
request and in the trace
log, including when an earlier act already typed them into the page. With the flag on, each act
logs its instruction and a trace of candidate descriptions at info level.

## Known limits

- Decision-model usage is logged but not part of `result.metadata.usage`. With `tools`, an argument LLM call
  started speculatively and not used finishes after the act has returned, and its tokens are not
  counted anywhere.
- Thresholds (0.7 accept, 0.1 match veto, 0.5 match doubt) were set on the act and breadth suites with a none-of-the-above entry and carried over to the yes/no.
  The cache-check threshold (0.35) comes from direct API probes; no eval exercises the cache path.
- No eval exercises page-state fail-fast or `retryNoEffect` end to end; both have unit tests only.
- Modifier chords, file upload and unquoted `<select>` options on selects with more than 254
  options go to the LLM.
