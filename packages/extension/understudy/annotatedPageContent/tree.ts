import type { Progress } from "../progress.js";
import type { PreparedApcDocument, PreparedApcNode } from "./candidates.js";
import { isHiddenFromView } from "./actions.js";
import { collapseWhitespace, describeApcNode } from "./describe.js";
import type { ApcScopeMembership } from "./scopes.js";

export type ApcCandidateTree = {
  /**
   * The tree for the targets in `ids`, or for all of them. Over `targetChars`, it is cut down to
   * those targets & the context nearest them. The IDs printed are always exactly the targets.
   */
  print(options?: { ids?: ReadonlySet<string>; targetChars?: number }): string;
  /** The targets in page order, divided so each group fits one request. */
  groups(limits: { maxChoices: number; targetChars: number }): string[][];
};

/** Only resolved action targets receive IDs; other nodes provide scoped page context. */
export function buildApcCandidateTree(
  nodes: readonly PreparedApcNode[],
  frameIdsByDocument: ReadonlyMap<PreparedApcDocument, string>,
  membership: ApcScopeMembership,
  idsByNode: ReadonlyMap<PreparedApcNode, string>,
  progress: Progress,
): ApcCandidateTree {
  progress.throwIfStopped();
  if (!idsByNode.size) return { print: () => "", groups: () => [] };
  const scopesByFrame = new Map<string, { wholeDocument: boolean; nodeIds: Set<number> }>();
  for (const scope of membership.scopes) {
    const group = scopesByFrame.get(scope.frameId) ?? {
      wholeDocument: false,
      nodeIds: new Set<number>(),
    };
    group.wholeDocument ||= scope.rootNodeId === undefined;
    for (const id of scope.nodeIds) group.nodeIds.add(id);
    if (
      scope.rootNodeId !== undefined &&
      membership.liveNodeIdsByFrame.get(scope.frameId)?.has(scope.rootNodeId)
    )
      group.nodeIds.add(scope.rootNodeId);
    scopesByFrame.set(scope.frameId, group);
  }

  const framesWithTargets = new Set(
    [...idsByNode.keys()].flatMap((node) => frameIdsByDocument.get(node.document) ?? []),
  );
  const entries: TreeEntry[] = [];
  // The entry a node's children hang from: its own, or its nearest printed ancestor's.
  const entryByNode = new Map<PreparedApcNode, number | undefined>();
  const inScope = new Map<PreparedApcNode, boolean>();
  const omittedControls = new Set<PreparedApcNode>();
  for (const node of nodes) {
    progress.throwIfStopped();
    const frameId = frameIdsByDocument.get(node.document);
    if (!frameId || !framesWithTargets.has(frameId)) continue;
    const scope = scopesByFrame.get(frameId)!;
    const parent = node.parent?.document === node.document ? node.parent : undefined;
    const attributes = node.source.contentAttributes ?? {};
    const domId = attributes.commonAncestorDomNodeId;
    // Scope membership contains elements. APC text nodes can carry their own text-node IDs.
    const inheritsScope =
      domId === undefined || attributes.attributeType === "CONTENT_ATTRIBUTE_TEXT";
    const included =
      (scope.wholeDocument && attributes.attributeType === "CONTENT_ATTRIBUTE_ROOT") ||
      (domId !== undefined && scope.nodeIds.has(domId)) ||
      (inheritsScope && (parent ? inScope.get(parent) === true : scope.wholeDocument));
    inScope.set(node, included);

    const id = idsByNode.get(node);
    const selectable = id !== undefined;
    // Excluded controls can have descendants containing their entered values, & text a user
    // cannot see is not evidence about the page.
    const omitted =
      !selectable &&
      (node.ownsContent ||
        isHiddenFromView(attributes) ||
        (parent !== undefined && omittedControls.has(parent)));
    if (omitted) omittedControls.add(node);
    const parentEntry = parent ? entryByNode.get(parent) : undefined;
    entryByNode.set(node, parentEntry);
    // A selectable ancestor's description already carries this text.
    const repeated = node.labelSource !== undefined && idsByNode.has(node.labelSource);
    if (!included || node.internal || omitted || repeated) continue;

    const text =
      node.label ||
      attributes.textData?.textContent ||
      attributes.svgRootData?.innerText ||
      attributes.imageData?.imageCaption;
    const description = selectable
      ? node.description
      : describeApcNode(attributes, collapseWhitespace(text), progress);
    // Only a type word: no ID, no text, & no state.
    const bare = !selectable && /^[a-z_]+$/u.test(description);
    entryByNode.set(node, entries.length);
    entries.push({
      frameId,
      parent: parentEntry,
      id,
      lines: description.split("\n"),
      bare,
      collapsible: bare && collapsibleTypes.has(description),
      heading:
        attributes.attributeType === "CONTENT_ATTRIBUTE_HEADING" ||
        (attributes.attributeType === "CONTENT_ATTRIBUTE_LABEL" &&
          attributes.labelForDomNodeId === undefined),
      table: attributes.attributeType === "CONTENT_ATTRIBUTE_TABLE",
      groups:
        groupingTypes.has(attributes.attributeType ?? "") ||
        attributes.formControlData?.formControlType === "FORM_CONTROL_TYPE_FIELDSET",
      item:
        attributes.attributeType === "CONTENT_ATTRIBUTE_TABLE_ROW" ||
        attributes.attributeType === "CONTENT_ATTRIBUTE_LIST_ITEM",
    });
  }

  return candidateTree(entries, framesWithTargets, progress);
}

/** A group this small is printed whole when a target sits in it. */
const SMALL_GROUP_ENTRIES = 40;

function candidateTree(
  entries: readonly TreeEntry[],
  frames: ReadonlySet<string>,
  progress: Progress,
): ApcCandidateTree {
  const children: number[][] = entries.map(() => []);
  const roots: number[] = [];
  for (const [i, entry] of entries.entries())
    (entry.parent === undefined ? roots : children[entry.parent]!).push(i);
  const candidates = entries.flatMap((entry, i) => (entry.id === undefined ? [] : [i]));
  const whole = printEntries(entries, undefined, undefined, frames, progress);
  // An upper bound: with less printed, more wrappers collapse & lines sit shallower.
  const cost = entries.map(
    (entry, i) =>
      entry.lines.reduce((sum, line) => sum + line.length + 1, 0) +
      (entry.id === undefined ? 0 : entry.id.length + 3) +
      entry.lines.length * 2 * whole.depths[i]!,
  );
  const subtreeSize = entries.map(() => 1);
  const last = entries.map((_, i) => i);
  for (let i = entries.length - 1; i >= 0; i--) {
    const parent = entries[i]!.parent;
    if (parent === undefined) continue;
    subtreeSize[parent]! += subtreeSize[i]!;
    last[parent] = Math.max(last[parent]!, last[i]!);
  }
  const headingBefore: (number | undefined)[] = [];
  for (const siblings of [roots, ...children]) {
    let heading: number | undefined;
    for (const i of siblings) {
      headingBefore[i] = heading;
      if (entries[i]!.heading) heading = i;
    }
  }
  const subtree = (root: number): number[] => {
    const found: number[] = [];
    const pending = [root];
    while (pending.length) {
      const i = pending.pop()!;
      found.push(i);
      for (const child of children[i]!) pending.push(child);
    }
    return found;
  };

  const required = (targets: readonly number[]) => {
    const isTarget = new Set(targets);
    const included = new Set<number>();
    // Each line is counted with a line break, & the last line has none.
    let used = -1;
    const add = (i: number) => {
      if (included.has(i)) return;
      included.add(i);
      used += cost[i]!;
    };
    for (const target of targets) {
      for (let i: number | undefined = target; i !== undefined; i = entries[i]!.parent) {
        const visited = included.has(i);
        add(i);
        if (entries[i]!.item && !visited && subtreeSize[i]! <= SMALL_GROUP_ENTRIES)
          for (const part of subtree(i))
            if (entries[part]!.id === undefined || isTarget.has(part)) add(part);
        const heading = headingBefore[i];
        if (heading !== undefined) for (const part of subtree(heading)) add(part);
        if (entries[i]!.table) {
          const header = children[i]!.find((child) => !entries[child]!.heading);
          const rows = header === undefined ? [] : subtree(header);
          if (!rows.some((part) => isTarget.has(part))) for (const part of rows) add(part);
        }
        // Everything above an ancestor that is already printed has been handled.
        if (visited) break;
      }
    }
    return { included, used: () => used, add };
  };

  const select = (targets: readonly number[], targetChars: number): Set<number> => {
    const isTarget = new Set(targets);
    // Another request's choices are not context for this one.
    const skipped = (i: number) => entries[i]!.id !== undefined && !isTarget.has(i);
    const { included, used, add } = required(targets);
    const missingCost = (indices: readonly number[]) =>
      indices.reduce((sum, i) => (included.has(i) ? sum : sum + cost[i]!), 0);
    const hasTarget = entries.map((_, i) => isTarget.has(i));
    for (let i = entries.length - 1; i >= 0; i--) {
      const parent = entries[i]!.parent;
      if (parent !== undefined && hasTarget[i]) hasTarget[parent] = true;
    }

    const triedGroups = new Set<number>();
    for (const target of targets) {
      progress.throwIfStopped();
      let group: number | undefined;
      for (let i = entries[target]!.parent; i !== undefined; i = entries[i]!.parent) {
        if (entries[i]!.groups) {
          group = i;
          break;
        }
        if (subtreeSize[i]! > SMALL_GROUP_ENTRIES) break;
        group = i;
      }
      if (group === undefined || triedGroups.has(group)) continue;
      triedGroups.add(group);
      const members = subtree(group).filter((i) => !skipped(i));
      if (used() + missingCost(members) <= targetChars) for (const member of members) add(member);
    }

    // Text in a target's own container says more about it than text that only sits beside it.
    const nearestTargetWithin = (from: number, to: number, i: number): number => {
      let low = 0;
      let high = targets.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (targets[middle]! < i) low = middle + 1;
        else high = middle;
      }
      let nearest = Infinity;
      for (const target of [targets[low - 1], targets[low]])
        if (target !== undefined && target >= from && target <= to)
          nearest = Math.min(nearest, Math.abs(target - i));
      return nearest;
    };
    const levelsUp = entries.map(() => Infinity);
    const distance = entries.map(() => Infinity);
    const rest: number[] = [];
    for (const [i, entry] of entries.entries()) {
      if (included.has(i) || entry.bare || skipped(i)) continue;
      let levels = 0;
      let owner: number | undefined = entry.parent;
      while (owner !== undefined && !hasTarget[owner]) {
        // Chrome wraps some text in extra containers; those are not a level of the page.
        if (!entries[owner]!.collapsible) levels++;
        owner = entries[owner]!.parent;
      }
      levelsUp[i] = levels;
      distance[i] =
        owner === undefined
          ? nearestTargetWithin(0, entries.length - 1, i)
          : nearestTargetWithin(owner, last[owner]!, i);
      rest.push(i);
    }
    rest.sort((a, b) => levelsUp[a]! - levelsUp[b]! || distance[a]! - distance[b]! || a - b);
    for (const i of rest) {
      progress.throwIfStopped();
      if (used() >= targetChars) break;
      const path: number[] = [];
      for (
        let at: number | undefined = i;
        at !== undefined && !included.has(at);
        at = entries[at]!.parent
      )
        path.push(at);
      if (used() + missingCost(path) <= targetChars) for (const part of path) add(part);
    }
    return included;
  };

  return {
    print({ ids, targetChars } = {}) {
      progress.throwIfStopped();
      if (!ids) {
        if (targetChars === undefined || whole.text.length <= targetChars) return whole.text;
        return printEntries(entries, select(candidates, targetChars), undefined, frames, progress)
          .text;
      }
      const targets = candidates.filter((i) => ids.has(entries[i]!.id!));
      const active = new Set(targets);
      const included =
        targetChars === undefined ? required(targets).included : select(targets, targetChars);
      return printEntries(entries, included, active, frames, progress).text;
    },
    groups({ maxChoices, targetChars }) {
      progress.throwIfStopped();
      const fits = (targets: readonly number[]) =>
        targets.length <= maxChoices && required(targets).used() <= targetChars;
      if (fits(candidates)) return [candidates.map((i) => entries[i]!.id!)];
      const targetsIn = (root: number) => {
        let low = 0;
        let high = candidates.length;
        while (low < high) {
          const middle = (low + high) >> 1;
          if (candidates[middle]! < root) low = middle + 1;
          else high = middle;
        }
        const within: number[] = [];
        const inside = new Set(subtree(root));
        for (let at = low; at < candidates.length && candidates[at]! <= last[root]!; at++)
          if (inside.has(candidates[at]!)) within.push(candidates[at]!);
        return within;
      };
      const units: number[][] = [];
      const divide = (root: number) => {
        progress.throwIfStopped();
        const within = targetsIn(root);
        if (!within.length) return;
        if (fits(within)) {
          units.push(within);
          return;
        }
        if (entries[root]!.id !== undefined) units.push([root]);
        for (const child of children[root]!) divide(child);
      };
      for (const root of roots) divide(root);
      const groups: number[][] = [];
      for (const unit of units) {
        const current = groups.at(-1);
        if (
          current &&
          entries[current[0]!]!.frameId === entries[unit[0]!]!.frameId &&
          fits([...current, ...unit])
        )
          current.push(...unit);
        else groups.push([...unit]);
      }
      return groups.map((group) => group.map((i) => entries[i]!.id!));
    },
  };
}

function printEntries(
  entries: readonly TreeEntry[],
  included: ReadonlySet<number> | undefined,
  active: ReadonlySet<number> | undefined,
  frames: ReadonlySet<string>,
  progress: Progress,
): { text: string; depths: number[] } {
  const printedChildren = entries.map(() => 0);
  const kept = entries.map(() => false);
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    kept[i] = (!included || included.has(i)) && (!entry.bare || printedChildren[i]! > 0);
    if (kept[i] && entry.parent !== undefined) printedChildren[entry.parent]!++;
  }
  const linesByFrame = new Map<string, string[]>();
  const childDepths: number[] = [];
  const depths: number[] = [];
  for (const [i, entry] of entries.entries()) {
    progress.throwIfStopped();
    const depth = entry.parent === undefined ? 0 : childDepths[entry.parent]!;
    const skipped = !kept[i] || (entry.collapsible && printedChildren[i] === 1);
    childDepths[i] = skipped ? depth : depth + 1;
    depths[i] = depth;
    if (skipped) continue;
    const lines = linesByFrame.get(entry.frameId) ?? [];
    const prefix = "  ".repeat(depth);
    const id = entry.id !== undefined && (!active || active.has(i)) ? `[${entry.id}] ` : "";
    entry.lines.forEach((line, index) => lines.push(`${prefix}${index === 0 ? id : ""}${line}`));
    linesByFrame.set(entry.frameId, lines);
  }
  return {
    text: [...frames]
      .map((frameId) => linesByFrame.get(frameId)?.join("\n") ?? "")
      .filter(Boolean)
      .join("\n\n"),
    depths,
  };
}

type TreeEntry = {
  frameId: string;
  parent: number | undefined;
  id: string | undefined;
  lines: string[];
  bare: boolean;
  collapsible: boolean;
  heading: boolean;
  table: boolean;
  /** Holds things that belong together, such as a row's cells or a form's fields. */
  groups: boolean;
  /** A row or list item: what sits in it is what tells its controls from the next one's. */
  item: boolean;
};

const groupingTypes = new Set<string | number>([
  "CONTENT_ATTRIBUTE_TABLE_ROW",
  "CONTENT_ATTRIBUTE_LIST_ITEM",
  "CONTENT_ATTRIBUTE_FORM",
  "CONTENT_ATTRIBUTE_DIALOG_MODAL",
  "CONTENT_ATTRIBUTE_DIALOG_MODELESS",
]);

/** Structure that says nothing about its contents. Rows, lists, forms & labels group theirs. */
const collapsibleTypes = new Set(["root", "container"]);
