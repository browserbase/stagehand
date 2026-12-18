import { z } from "zod/v4";
import { CodeModeRunInputSchema, type facadeToolsFor } from "./contract.js";
import { transportSafeText } from "./output.js";
import type { StagehandFacadeScreenshot } from "./tools.js";

// Leave room for JSON-RPC framing in clients with a 64 KiB limit.
export const POST_RUN_BUDGET = 60_000;
const observations = ["snapshot", "screenshot"] as const;

export const PostRunInputSchema = CodeModeRunInputSchema.safeExtend({
  observe: z.enum(observations).optional(),
});

export const ObservedRunSchema = CodeModeRunInputSchema.safeExtend({
  observe: z.enum(observations),
});
export type ObservedRun = z.infer<typeof ObservedRunSchema>;

export type Observation =
  | { kind: "snapshot"; text: string }
  | { kind: "screenshot"; image: StagehandFacadeScreenshot; adjusted: boolean }
  | { kind: "unavailable"; reason: "closed" | "failed" | "lost" | "budget" };

// Only advertise a capability on hosts that actually implement it.
export function postRunTool(run: ReturnType<typeof facadeToolsFor>[0]) {
  return {
    ...run,
    description:
      run.description +
      ' For unknown controls, add observe:"snapshot" to navigation or actions for fresh IDs. For inline pixels use {"code":"await page.goto(url)","observe":"screenshot"} without calling page.screenshot(). Never return image bytes. Omit observe when the return value suffices.',
    inputSchema: {
      ...run.inputSchema,
      properties: {
        ...run.inputSchema.properties,
        observe: {
          type: "string",
          enum: observations,
          description:
            "After success, append one bounded snapshot or viewport JPEG. Partial trees can omit matches. If capture fails, inspect separately without repeating the action.",
        },
      },
    },
  };
}

const partial =
  "Partial snapshot. Omitted lines may contain matches. Use snapshot for the full tree.";
const region = /^(?:alert|alertdialog|dialog|status)$/iu;
const field =
  /^(?:input|textbox|combobox|checkbox|radio|select|switch|searchbox|spinbutton|slider)$/iu;
const action = /^(?:button|link|tab|menuitem|option)$/iu;
const group =
  /^(?:listitem|article|form|group|fieldset|LabelText|paragraph|dialog|alertdialog|alert|status)$/iu;

type Line = {
  text: string;
  indent: number;
  role: string;
  cost: number;
  start: number;
  end: number;
  parent?: Line;
  heading?: Line;
  label?: Line;
  header?: Line;
};

const size = (text: string) => Buffer.byteLength(JSON.stringify(transportSafeText(text)));

// The snapshot exposes an indented tree, not the DOM. Record subtree spans and
// scope headings to siblings so that adjacent cards don't inherit one another's titles.
function parseTree(tree: string): Line[] {
  const lines: Line[] = [];
  const stack: Line[] = [];
  const headings = new Map<Line | undefined, Line>();
  const previous = new Map<Line | undefined, Line>();
  for (const text of tree.split("\n")) {
    const match = /^([ \t]*)\[\d+-\d+\]\s+(?:scrollable, )?([\w-]+)/u.exec(text);
    if (!match) continue;
    const indent = match[1]!.length;
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop()!.end = lines.length;
    const parent = stack.at(-1);
    const role = match[2]!.toLowerCase();
    const sibling = previous.get(parent);
    const line: Line = {
      text,
      indent,
      role,
      parent,
      start: lines.length,
      end: 0,
      cost: size(text), // The two quote bytes stand in for an escaped newline.
      heading: role === "heading" ? undefined : headings.get(parent),
    };
    if (role === "heading") headings.set(parent, line);
    if (sibling && (field.test(role) || action.test(role))) {
      // Chrome often repeats a separate <label> verbatim in the accessible name.
      // Keep a distinct nearby label, but don't spend the budget on duplicates.
      const label = sibling.role === "labeltext" ? lines[sibling.start + 1] : sibling;
      if (
        label?.role === "statictext" &&
        label.cost <= 512 &&
        (label === sibling || label.parent === sibling)
      ) {
        const name = /: (.+)$/u.exec(label.text)?.[1];
        if (name && !text.replace(/(?: \[(?:checked|selected)\])+$/u, "").endsWith(": " + name))
          line.label = sibling;
      }
    }
    previous.set(parent, line);
    lines.push(line);
    stack.push(line);
  }
  for (const line of stack) line.end = lines.length;
  return lines;
}

// Keep the edges for navigation, then sample the interior of long repeated lists.
function* spread(items: Line[]) {
  if (items.length) yield items[0]!;
  if (items.length > 1) yield items.at(-1)!;
  const ranges: [number, number][] = [[1, items.length - 1]];
  for (let i = 0; i < ranges.length; i++) {
    const [lo, hi] = ranges[i]!;
    if (lo >= hi) continue;
    const mid = Math.floor((lo + hi) / 2);
    yield items[mid]!;
    ranges.push([lo, mid], [mid + 1, hi]);
  }
}

export function focusedTree(tree: string, budget = 6000): string {
  if (size(tree) <= budget) return tree;
  const lines = parseTree(tree);
  const tiers: Line[][] = [[], [], [], [], []];
  const tables = new Map<Line, { header: Line; lastWasHeader: boolean }>();
  let liveEnd = 0;
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (region.test(line.role)) liveEnd = Math.max(liveEnd, line.end);
    // Never separate a row's controls from its cells. Small semantic groups
    // also travel together, but a long form can contain many independent controls.
    const smallGroup =
      group.test(line.role) &&
      line.end - i <= 16 &&
      lines.slice(i, line.end).reduce((n, child) => n + child.cost, 0) <= budget / 2;
    const whole = line.role === "row" || smallGroup;
    const end = whole ? line.end : i + 1;
    // In long dialogs, prioritize the controls over surrounding prose.
    const inRegion = i < liveEnd;
    let priority = inRegion ? 1 : 4;
    let hasHeader = false;
    for (let j = i; j < end; j++) {
      const { role, text } = lines[j]!;
      if (role === "columnheader") hasHeader = true;
      if (region.test(role)) priority = 0;
      else if (field.test(role) || /\[(selected|checked)\]$/u.test(text))
        priority = inRegion ? 0 : Math.min(priority, 1);
      else if (action.test(role)) priority = inRegion ? 0 : Math.min(priority, 2);
      else if (role === "heading" || role === "columnheader") priority = Math.min(priority, 3);
    }
    // A new section can repeat the column headers. Only link to the current
    // header band, including consecutive rows of multi-level headers.
    if (line.role === "row") {
      let table = line.parent;
      while (table && !/^(table|grid|treegrid)$/.test(table.role)) table = table.parent;
      if (table) {
        const section = tables.get(table);
        if (section && (!hasHeader || section.lastWasHeader)) line.header = section.header;
        if (hasHeader) tables.set(table, { header: line, lastWasHeader: true });
        else if (section) section.lastWasHeader = false;
      }
    }
    tiers[priority]!.push(line);
    line.end = end;
    i = end;
  }

  // Commit each group and its context together, charging shared ancestors once.
  let remaining = budget - size(partial);
  const selected = new Set<Line>();
  function include(candidate: Line) {
    const pending = [candidate];
    const batch = new Set<Line>();
    let cost = 0;
    while (pending.length) {
      const node = pending.pop()!;
      if (selected.has(node) || batch.has(node)) continue;
      for (let i = node.start; i < node.end; i++) {
        const line = lines[i]!;
        if (selected.has(line) || batch.has(line)) continue;
        cost += line.cost;
        if (cost > remaining) return;
        batch.add(line);
      }
      if (node.parent) pending.push(node.parent);
      if (node.heading && node.heading.cost <= budget / 2) pending.push(node.heading);
      if (node.label) pending.push(node.label);
      if (node.header) pending.push(node.header);
    }
    for (const line of batch) selected.add(line);
    remaining -= cost;
  }
  for (const tier of tiers) {
    for (const candidate of spread(tier)) {
      if (remaining < 8) break;
      include(candidate);
    }
  }
  return [partial, ...lines.filter((line) => selected.has(line)).map((line) => line.text)].join(
    "\n",
  );
}
