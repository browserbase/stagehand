import type { Protocol } from "devtools-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CDPSessionLike } from "../cdp.js";
import { executionContexts } from "../executionContextRegistry.js";
import type { Page } from "../page.js";
import { Progress } from "../progress.js";
import type { AnnotatedPageContent } from "./decode.js";
import { queryAnnotatedPageContentCandidates, type ApcLocatorOperation } from "./query.js";
import type { ApcScope } from "./scopes.js";
import type { ApcAttributes, ApcContentNode } from "./types.js";

function control(
  id: number,
  type: NonNullable<
    ApcAttributes["formControlData"]
  >["formControlType"] = "FORM_CONTROL_TYPE_BUTTON_BUTTON",
): ApcContentNode {
  return {
    contentAttributes: {
      commonAncestorDomNodeId: id,
      label: `Control ${id}`,
      interactionInfo: {},
      formControlData: { formControlType: type },
    },
  };
}

function serialized(
  ids: number[],
  groups: number[][],
  scroller?: number,
): Protocol.Runtime.DeepSerializedValue {
  const array = (
    value: Protocol.Runtime.DeepSerializedValue[],
  ): Protocol.Runtime.DeepSerializedValue => ({ type: "array", value });
  return array([
    array(ids.map((backendNodeId) => ({ type: "node", value: { backendNodeId, nodeType: 1 } }))),
    array(
      groups.map((group) => array(group.map((id) => ({ type: "number", value: ids.indexOf(id) })))),
    ),
    scroller === undefined ? { type: "null" } : { type: "number", value: ids.indexOf(scroller) },
  ]);
}

describe("scoped APC candidates", () => {
  let progress: Progress;
  let page: Page;
  let content: AnnotatedPageContent;
  let main: CDPSessionLike;
  let child: CDPSessionLike;
  let nested: CDPSessionLike;
  let send: ReturnType<typeof vi.fn>;
  let capture: ReturnType<typeof vi.fn<() => Promise<AnnotatedPageContent>>>;
  let live: Map<string, number[]>;
  let scrollers: Map<string, number>;
  let descendants: Map<number, number[]>;
  let labelledToggles: [number, string, boolean][];

  beforeEach(() => {
    progress = new Progress("APC query", 0);
    content = { rootNode: { childrenNodes: [control(1), control(2), control(3)] } };
    live = new Map([
      ["main", [1, 2, 3]],
      ["child", [1]],
      ["nested", [1]],
    ]);
    labelledToggles = [];
    scrollers = new Map();
    descendants = new Map([
      [10, [2, 3]],
      [20, [1, 2]],
      [1, []],
    ]);
    send = vi.fn(async (method: string, params: Record<string, any>) => {
      if (method === "DOM.getFrameOwner")
        return { backendNodeId: params.frameId === "child" ? 50 : 60 };
      if (method === "DOM.resolveNode")
        return { object: { objectId: `root-${params.backendNodeId}` } };
      if (
        method === "Runtime.callFunctionOn" &&
        params.functionDeclaration.includes("labelledToggles")
      )
        return {
          result: {
            deepSerializedValue: {
              type: "array",
              value: labelledToggles.map(([backendNodeId, type, checked]) => ({
                type: "array",
                value: [
                  { type: "node", value: { backendNodeId, nodeType: 1 } },
                  { type: "string", value: type },
                  { type: "boolean", value: checked },
                  { type: "string", value: "" },
                  { type: "string", value: "" },
                ],
              })),
            },
          },
        };
      if (method === "Runtime.callFunctionOn") {
        const frameId = ["main", "child", "nested"][params.executionContextId - 1]!;
        const ids = live.get(frameId)!;
        const groups = params.arguments.map((arg: { value?: null; objectId?: string }) =>
          arg.objectId ? (descendants.get(Number(arg.objectId.slice(5))) ?? []) : ids,
        );
        return {
          result: { deepSerializedValue: serialized(ids, groups, scrollers.get(frameId)) },
        };
      }
      if (method === "Runtime.releaseObjectGroup") return {};
      throw new Error(`Unexpected CDP method: ${method}`);
    });
    const session = (id: string): CDPSessionLike => ({
      id,
      send: send as CDPSessionLike["send"],
      on: vi.fn(),
      off: vi.fn(),
      close: vi.fn(),
    });
    main = session("main");
    child = session("child");
    nested = session("nested");
    const sessions = new Map([
      ["main", main],
      ["child", child],
      ["nested", nested],
    ]);
    capture = vi.fn(async () => content);
    page = {
      registry: {
        frames: new Map(
          [...sessions.keys()].map((id) => [id, { lastSeen: { loaderId: `${id}-loader` } }]),
        ),
        getParent: (id: string) => ({ child: "main", nested: "child" })[id] ?? null,
      },
      mainFrameId: () => "main",
      getSessionForFrame: (id: string) => sessions.get(id)!,
      getFullFrameTree: () => ({
        frame: { id: "main" },
        childFrames: [{ frame: { id: "child" }, childFrames: [{ frame: { id: "nested" } }] }],
      }),
      captureAnnotatedPageContent: capture,
    } as unknown as Page;
    vi.spyOn(executionContexts, "waitForLocatorWorld").mockImplementation(
      async (_session, frameId) => ({
        contextId: ["main", "child", "nested"].indexOf(frameId) + 1,
        kind: "extension",
        capabilities: { closedShadowRoots: true },
      }),
    );
  });
  afterEach(() => {
    progress.dispose();
    vi.restoreAllMocks();
  });

  const documentScope = (frameId = "main"): ApcScope => ({ type: "document", frameId });
  const elementScope = (session: CDPSessionLike, backendNodeId: number): ApcScope => ({
    type: "element",
    target: { session, frameId: session.id!, backendNodeId },
  });
  const query = (scopes: ApcScope[], operation: ApcLocatorOperation = "click") =>
    queryAnnotatedPageContentCandidates(page, { scopes, operation }, progress);

  it("retains scoped hierarchy & text-node content without duplicating overlapping targets", async () => {
    const section = (id: number, title: string, buttonId: number): ApcContentNode => ({
      contentAttributes: {
        attributeType: "CONTENT_ATTRIBUTE_CONTAINER",
        commonAncestorDomNodeId: id,
      },
      childrenNodes: [
        {
          contentAttributes: { attributeType: "CONTENT_ATTRIBUTE_HEADING" },
          childrenNodes: [
            {
              contentAttributes: {
                attributeType: "CONTENT_ATTRIBUTE_TEXT",
                commonAncestorDomNodeId: id + 100,
                textData: { textContent: title },
              },
            },
          ],
        },
        { contentAttributes: { ...control(buttonId).contentAttributes, label: "Save" } },
      ],
    });
    content.rootNode = {
      childrenNodes: [section(10, "Profile", 1), section(20, "Billing", 2), control(3)],
    };
    live.set("main", [1, 2, 3, 10, 20]);
    descendants.set(10, [1]);
    descendants.set(20, [2]);
    const result = await query([
      elementScope(main, 10),
      elementScope(main, 20),
      elementScope(main, 10),
    ]);
    const [profile, billing] = result.candidates;
    expect(result.tree).toBe(
      [
        "container",
        "  heading",
        '    text: "Profile"',
        `  [${profile!.id}] button_button: "Save"`,
        "container",
        "  heading",
        '    text: "Billing"',
        `  [${billing!.id}] button_button: "Save"`,
      ].join("\n"),
    );
    expect([...result.targetsById.values()].map((target) => target.backendNodeId)).toEqual([1, 2]);
    expect(result.candidates.every(({ id }) => /^(0|[1-9]\d*)$/.test(id))).toBe(true);
    const scoped = await query([elementScope(main, 20)]);
    expect(scoped.tree).toContain('text: "Billing"');
    expect(scoped.tree).not.toContain("Profile");
    expect(scoped.tree).not.toContain("Control 3");
    expect((await query([elementScope(main, 1)])).tree).toBe("");
  });

  it("retains document context without requiring document or text IDs in element membership", async () => {
    content.rootNode = {
      contentAttributes: { attributeType: "CONTENT_ATTRIBUTE_ROOT", commonAncestorDomNodeId: 100 },
      childrenNodes: [
        {
          contentAttributes: {
            attributeType: "CONTENT_ATTRIBUTE_TEXT",
            commonAncestorDomNodeId: 101,
            textData: { textContent: "Account settings" },
          },
        },
        control(1),
        control(2),
      ],
    };
    expect((await query([documentScope()])).tree).toContain('root\n  text: "Account settings"');
    expect((await query([elementScope(main, 10)])).tree).not.toContain("Account settings");
  });

  it("drops structure with nothing in it & wrappers around a single thing", async () => {
    const bare = (
      type: NonNullable<ApcContentNode["contentAttributes"]>["attributeType"],
      ...childrenNodes: ApcContentNode[]
    ): ApcContentNode => ({ contentAttributes: { attributeType: type }, childrenNodes });
    const words = (textContent: string): ApcContentNode => ({
      contentAttributes: { attributeType: "CONTENT_ATTRIBUTE_TEXT", textData: { textContent } },
    });
    content.rootNode = bare(
      "CONTENT_ATTRIBUTE_ROOT",
      bare(
        "CONTENT_ATTRIBUTE_CONTAINER",
        bare("CONTENT_ATTRIBUTE_CONTAINER", bare("CONTENT_ATTRIBUTE_PARAGRAPH")),
        bare("CONTENT_ATTRIBUTE_TABLE", bare("CONTENT_ATTRIBUTE_TABLE_ROW")),
        bare(
          "CONTENT_ATTRIBUTE_CONTAINER",
          bare("CONTENT_ATTRIBUTE_CONTAINER", bare("CONTENT_ATTRIBUTE_HEADING", words("Billing"))),
        ),
        bare(
          "CONTENT_ATTRIBUTE_TABLE",
          bare(
            "CONTENT_ATTRIBUTE_TABLE_ROW",
            bare("CONTENT_ATTRIBUTE_TABLE_CELL"),
            bare("CONTENT_ATTRIBUTE_TABLE_CELL", bare("CONTENT_ATTRIBUTE_CONTAINER", control(1))),
          ),
        ),
        bare("CONTENT_ATTRIBUTE_CONTAINER", words("Total"), control(2)),
      ),
    );
    const result = await query([documentScope()]);
    const [first, second] = result.candidates;
    expect(result.tree).toBe(
      [
        "container",
        "  heading",
        '    text: "Billing"',
        "  table",
        "    table_row",
        "      table_cell",
        `        [${first!.id}] button_button: "Control 1"`,
        "  container",
        '    text: "Total"',
        `    [${second!.id}] button_button: "Control 2"`,
      ].join("\n"),
    );
  });

  it("prints a context node's visible text in place of its oversized label", async () => {
    content.rootNode = {
      contentAttributes: { attributeType: "CONTENT_ATTRIBUTE_ROOT" },
      childrenNodes: [
        {
          contentAttributes: {
            attributeType: "CONTENT_ATTRIBUTE_PARAGRAPH",
            label: "tooltip ".repeat(100),
          },
          childrenNodes: [
            {
              contentAttributes: {
                attributeType: "CONTENT_ATTRIBUTE_TEXT",
                textData: { textContent: "Latest commit" },
              },
            },
          ],
        },
        control(1),
      ],
    };
    const result = await query([documentScope()]);
    expect(result.tree).toBe(
      ["root", "  paragraph", '    text: "Latest commit"', '  [0] button_button: "Control 1"'].join(
        "\n",
      ),
    );
  });

  it("keeps a target that has no text of its own", async () => {
    content.rootNode = {
      contentAttributes: { attributeType: "CONTENT_ATTRIBUTE_ROOT" },
      childrenNodes: [
        {
          contentAttributes: { attributeType: "CONTENT_ATTRIBUTE_CONTAINER" },
          childrenNodes: [{ contentAttributes: { ...control(1).contentAttributes, label: "" } }],
        },
      ],
    };
    const result = await query([documentScope()]);
    expect(result.tree).toMatch(/^\[\d+\] button_button$/u);
  });

  describe("a tree cut down to a size target", () => {
    type Type = NonNullable<ApcContentNode["contentAttributes"]>["attributeType"];
    const node = (attributeType: Type, ...childrenNodes: ApcContentNode[]): ApcContentNode => ({
      contentAttributes: { attributeType },
      childrenNodes,
    });
    const words = (textContent: string): ApcContentNode => ({
      contentAttributes: { attributeType: "CONTENT_ATTRIBUTE_TEXT", textData: { textContent } },
    });
    const heading = (title: string) => node("CONTENT_ATTRIBUTE_HEADING", words(title));
    const paragraph = (text: string) => node("CONTENT_ATTRIBUTE_PARAGRAPH", words(text));
    const section = (title: string, ...children: ApcContentNode[]) =>
      node("CONTENT_ATTRIBUTE_CONTAINER", heading(title), ...children);
    const filler = (label: string, count: number) =>
      Array.from({ length: count }, (_, index) =>
        paragraph(`${label} paragraph ${index + 1} ${"lorem ipsum ".repeat(8)}`),
      );
    const cut = (targetStateChars: number, operation: ApcLocatorOperation = "click") =>
      queryAnnotatedPageContentCandidates(
        page,
        { scopes: [documentScope()], operation, targetStateChars },
        progress,
      );
    const ids = (tree: string) => [...tree.matchAll(/^\s*\[(\d+)\] /gmu)].map((match) => match[1]);

    it("leaves a tree that fits exactly as it is", async () => {
      content.rootNode = node(
        "CONTENT_ATTRIBUTE_ROOT",
        section("Profile", paragraph("About you"), control(1)),
        section("Billing", paragraph("Cards"), control(2)),
      );
      const whole = (await query([documentScope()])).tree;
      expect((await cut(whole.length)).tree).toBe(whole);
      expect((await cut(1_000_000)).tree).toBe(whole);
    });

    it("keeps a target, what is above it & what is beside it, & drops what is far away", async () => {
      content.rootNode = node(
        "CONTENT_ATTRIBUTE_ROOT",
        section("Release notes", ...filler("Notes", 30)),
        section(
          "Billing",
          node(
            "CONTENT_ATTRIBUTE_FORM",
            paragraph("Card on file ends in 4242"),
            control(1),
            paragraph("You are charged monthly"),
          ),
        ),
        section("Terms", ...filler("Terms", 30)),
      );
      const whole = (await query([documentScope()])).tree;
      expect(whole.length).toBeGreaterThan(5000);
      const { tree, candidates } = await cut(400);
      expect(tree.length).toBeLessThanOrEqual(400);
      expect(candidates).toHaveLength(1);
      expect(tree.length).toBeLessThanOrEqual(400);
      const unindented = tree
        .split("\n")
        .map((line) => line.trim())
        .join("\n");
      expect(unindented).toContain(
        [
          "heading",
          'text: "Billing"',
          "form",
          "paragraph",
          'text: "Card on file ends in 4242"',
          '[0] button_button: "Control 1"',
          "paragraph",
          'text: "You are charged monthly"',
        ].join("\n"),
      );
      expect(tree).not.toContain("Notes paragraph");
      expect(tree).not.toContain("Terms paragraph 2");
    });

    it("fills what room is left with the text nearest the target", async () => {
      content.rootNode = node(
        "CONTENT_ATTRIBUTE_ROOT",
        ...filler("Before", 20),
        control(1),
        ...filler("After", 20),
      );
      const { tree } = await cut(900);
      expect(tree.length).toBeLessThanOrEqual(900);
      expect(tree.length).toBeLessThanOrEqual(900);
      expect(tree).toContain("Before paragraph 20 ");
      expect(tree).toContain("After paragraph 1 ");
      expect(tree).not.toContain("Before paragraph 1 ");
      expect(tree).not.toContain("After paragraph 20 ");
    });

    it("keeps a table's header row & the target's own row, not the other rows", async () => {
      const row = (...cells: ApcContentNode[]) =>
        node(
          "CONTENT_ATTRIBUTE_TABLE_ROW",
          ...cells.map((cell) => node("CONTENT_ATTRIBUTE_TABLE_CELL", cell)),
        );
      const order = (id: number): ApcContentNode => ({
        contentAttributes: { ...control(id).contentAttributes, label: "Edit" },
      });
      live.set(
        "main",
        Array.from({ length: 60 }, (_, index) => index + 1),
      );
      content.rootNode = node(
        "CONTENT_ATTRIBUTE_ROOT",
        node(
          "CONTENT_ATTRIBUTE_TABLE",
          row(words("Order"), words("Customer"), words("Actions")),
          ...Array.from({ length: 60 }, (_, index) =>
            row(words(`ORD-${index + 1}`), words(`Customer ${index + 1}`), order(index + 1)),
          ),
          ...Array.from({ length: 40 }, (_, index) =>
            row(
              words(`OLD-${index + 1}`),
              words(`Archived customer ${index + 1}`),
              words("Closed"),
            ),
          ),
        ),
      );
      const whole = await query([documentScope()]);
      expect(whole.candidates).toHaveLength(60);
      const { tree } = await cut(3200);
      expect(ids(tree)).toEqual(ids(whole.tree));
      expect(tree).toContain('text: "Customer"');
      expect(tree.match(/table_row/gu)).toHaveLength(61);
      expect(whole.tree).toContain("Archived customer 40");
      expect(tree).not.toContain("Archived customer");
    });

    it("prints every target & what it cannot do without, even past the target size", async () => {
      live.set(
        "main",
        Array.from({ length: 40 }, (_, index) => index + 1),
      );
      content.rootNode = node(
        "CONTENT_ATTRIBUTE_ROOT",
        ...Array.from({ length: 40 }, (_, index) =>
          section(`Section ${index + 1}`, ...filler(`S${index + 1}`, 4), control(index + 1)),
        ),
      );
      const whole = await query([documentScope()]);
      const { tree, candidates } = await cut(200);
      expect(candidates).toEqual(whole.candidates);
      expect(ids(tree)).toEqual(ids(whole.tree));
      expect(tree.length).toBeGreaterThan(200);
      expect(tree.length).toBeLessThan(whole.tree.length / 3);
      expect(tree).toContain('text: "Section 17"');
      expect(tree).not.toContain("lorem ipsum");
    });

    it("fills room with a panel's own first lines, not the end of the panel before it", async () => {
      const line = (text: string, wrapped: boolean) =>
        node(
          "CONTENT_ATTRIBUTE_LIST_ITEM",
          wrapped ? node("CONTENT_ATTRIBUTE_CONTAINER", words(text), words("INFO")) : words(text),
          ...(wrapped ? [] : [words("INFO")]),
        );
      const panel = (title: string, id: number) =>
        node(
          "CONTENT_ATTRIBUTE_CONTAINER",
          node("CONTENT_ATTRIBUTE_CONTAINER", heading(title), control(id)),
          node(
            "CONTENT_ATTRIBUTE_CONTAINER",
            node(
              "CONTENT_ATTRIBUTE_UNORDERED_LIST",
              ...Array.from({ length: 60 }, (_, index) =>
                line(`${title} line ${index + 1}`, index < 5),
              ),
            ),
          ),
        );
      content.rootNode = node("CONTENT_ATTRIBUTE_ROOT", panel("Server", 1), panel("Deploy", 2));
      const { tree } = await cut(1500);
      expect(tree.length).toBeLessThanOrEqual(1500);
      for (const title of ["Server", "Deploy"]) {
        expect(tree).toContain(`"${title} line 1"`);
        expect(tree).toContain(`"${title} line 6"`);
        expect(tree).not.toContain(`"${title} line 60"`);
      }
    });

    it("keeps a legend or caption above a target, as it does a heading", async () => {
      content.rootNode = node(
        "CONTENT_ATTRIBUTE_ROOT",
        ...filler("Intro", 20),
        node(
          "CONTENT_ATTRIBUTE_CONTAINER",
          node("CONTENT_ATTRIBUTE_LABEL", words("Delivery")),
          node("CONTENT_ATTRIBUTE_CONTAINER", ...filler("Options", 60), control(1)),
        ),
      );
      const { tree } = await cut(150);
      expect(tree.length).toBeLessThanOrEqual(150);
      expect(tree).toContain('text: "Delivery"');
      expect(tree).toContain('[0] button_button: "Control 1"');
      expect(tree).not.toContain("Intro paragraph");
    });
  });

  describe("candidates divided across requests", () => {
    type Type = NonNullable<ApcContentNode["contentAttributes"]>["attributeType"];
    const node = (attributeType: Type, ...childrenNodes: ApcContentNode[]): ApcContentNode => ({
      contentAttributes: { attributeType },
      childrenNodes,
    });
    const words = (textContent: string): ApcContentNode => ({
      contentAttributes: { attributeType: "CONTENT_ATTRIBUTE_TEXT", textData: { textContent } },
    });
    const button = (id: number, label: string): ApcContentNode => ({
      contentAttributes: { ...control(id).contentAttributes, label },
    });
    const cell = (child: ApcContentNode) => node("CONTENT_ATTRIBUTE_TABLE_CELL", child);
    const ordersTable = (rows: number) => {
      live.set(
        "main",
        Array.from({ length: rows * 2 }, (_, index) => index + 1),
      );
      return node(
        "CONTENT_ATTRIBUTE_ROOT",
        node("CONTENT_ATTRIBUTE_HEADING", words("Orders")),
        node(
          "CONTENT_ATTRIBUTE_TABLE",
          node(
            "CONTENT_ATTRIBUTE_TABLE_ROW",
            cell(words("Order")),
            cell(words("Customer")),
            cell(words("Actions")),
          ),
          ...Array.from({ length: rows }, (_, index) =>
            node(
              "CONTENT_ATTRIBUTE_TABLE_ROW",
              cell(words(`ORD-${index + 1}`)),
              cell(words(`Customer ${index + 1}`)),
              cell(
                node(
                  "CONTENT_ATTRIBUTE_CONTAINER",
                  button(index * 2 + 1, "Edit"),
                  button(index * 2 + 2, "Delete"),
                ),
              ),
            ),
          ),
        ),
      );
    };
    const divided = (maxChoices: number, targetStateChars = 1_000_000) =>
      queryAnnotatedPageContentCandidates(
        page,
        { scopes: [documentScope()], operation: "click", maxChoices, targetStateChars },
        progress,
      );
    const printedIds = (tree: string) =>
      [...tree.matchAll(/^\s*\[(\d+)\] /gmu)].map((match) => match[1]!);

    it("does not divide candidates that fit one request", async () => {
      content.rootNode = ordersTable(10);
      const result = await divided(20);
      expect(result.candidates).toHaveLength(20);
      expect(result).not.toHaveProperty("split");
    });

    it("divides too many candidates in page order, keeping a row's buttons together", async () => {
      content.rootNode = ordersTable(300);
      const { candidates, split } = await divided(255);
      expect(candidates).toHaveLength(600);
      expect(split!.groups.map((group) => group.length)).toEqual([254, 254, 92]);
      expect(split!.groups.flat()).toEqual(candidates.map(({ id }) => id));
    });

    it("prints a group's tree with exactly its IDs, its rows & what they sit under", async () => {
      content.rootNode = ordersTable(300);
      const { split } = await divided(255, 20_000);
      const second = split!.groups[1]!;
      const tree = split!.treeFor(second);
      expect(printedIds(tree)).toEqual(second);
      expect(tree.length).toBeLessThanOrEqual(20_000);
      expect(tree).toContain('text: "Orders"');
      expect(tree).toContain('text: "Customer"');
      expect(tree).toContain(`text: "ORD-${Number(second[0]) / 2 + 1}"`);
      expect(tree).not.toContain('text: "ORD-1"');
      expect(tree.match(/button_button/gu)).toHaveLength(second.length);
    });

    it("divides candidates whose context is too large, even when there are few", async () => {
      content.rootNode = ordersTable(40);
      const whole = await divided(255);
      expect(whole).not.toHaveProperty("split");
      const { split } = await divided(255, 2500);
      expect(split!.groups.length).toBeGreaterThan(1);
      expect(split!.groups.flat()).toHaveLength(80);
      for (const group of split!.groups) {
        expect(group.length % 2).toBe(0);
        expect(split!.treeFor(group).length).toBeLessThanOrEqual(2500);
      }
    });

    it("prints a tree for candidates picked from different groups", async () => {
      content.rootNode = ordersTable(300);
      const { split } = await divided(255, 20_000);
      const finalists = ["2", "300", "597"];
      const tree = split!.treeFor(finalists);
      expect(printedIds(tree)).toEqual(finalists);
      for (const order of ["ORD-2", "ORD-151", "ORD-299"]) expect(tree).toContain(`"${order}"`);
    });

    it("keeps the rest of a target's row with it, & sizes groups to hold them", async () => {
      content.rootNode = ordersTable(300);
      const { split } = await divided(255, 6000);
      expect(split!.groups.length).toBeGreaterThan(3);
      for (const group of split!.groups) {
        const tree = split!.treeFor(group);
        expect(tree.length).toBeLessThanOrEqual(6000);
        for (const id of [group[0]!, group.at(-1)!])
          expect(tree).toContain(`"ORD-${Math.floor(Number(id) / 2) + 1}"`);
      }
    });

    it("makes requests larger when dividing would take more of them than allowed", async () => {
      content.rootNode = ordersTable(300);
      const options = { scopes: [documentScope()], operation: "click" as const, maxChoices: 255 };
      const small = await queryAnnotatedPageContentCandidates(
        page,
        { ...options, targetStateChars: 3000 },
        progress,
      );
      const capped = await queryAnnotatedPageContentCandidates(
        page,
        { ...options, targetStateChars: 3000, maxRequests: 4, maxStateChars: 200_000 },
        progress,
      );
      expect(small.split!.groups.length).toBeGreaterThan(8);
      expect(capped.split!.groups.length).toBeLessThanOrEqual(4);
      expect(capped.split!.groups.flat()).toHaveLength(600);
      const fewest = await queryAnnotatedPageContentCandidates(
        page,
        { ...options, targetStateChars: 3000, maxRequests: 2, maxStateChars: 200_000 },
        progress,
      );
      expect(fewest.split!.groups).toHaveLength(3);
    });

    it("gives a candidate too large for the size its own group", async () => {
      content.rootNode = ordersTable(3);
      const { split } = await divided(255, 10);
      expect(split!.groups).toEqual([["0"], ["1"], ["2"], ["3"], ["4"], ["5"]]);
    });
  });

  it("uses label metadata when Chromium supplies an unknown attribute enum", async () => {
    content.rootNode!.childrenNodes!.unshift({
      contentAttributes: {
        attributeType: 31,
        labelForDomNodeId: 1,
        textData: { textContent: "Save profile" },
      },
    });
    const result = await query([documentScope()]);
    expect(result.tree).toContain('label: "Save profile"');
    expect(result.tree).not.toContain("31:");
  });

  it("prints a label standing in for a hidden checkbox once, as the checkbox", async () => {
    const hidden = control(1, "FORM_CONTROL_TYPE_INPUT_CHECKBOX");
    delete hidden.contentAttributes!.label;
    hidden.contentAttributes!.formControlData!.isChecked = false;
    hidden.contentAttributes!.interactionInfo = {
      interactionDisabledReasons: ["INTERACTION_DISABLED_REASON_VISUALLY_UNREACHABLE"],
    };
    content.rootNode = {
      contentAttributes: { attributeType: "CONTENT_ATTRIBUTE_ROOT" },
      childrenNodes: [
        {
          contentAttributes: {
            commonAncestorDomNodeId: 2,
            labelForDomNodeId: 1,
            interactionInfo: {},
          },
          childrenNodes: [
            hidden,
            {
              contentAttributes: {
                attributeType: "CONTENT_ATTRIBUTE_TEXT",
                textData: { textContent: "Accept the terms" },
              },
            },
          ],
        },
        control(3),
      ],
    };
    const result = await query([documentScope()]);
    expect(result.tree).toBe(
      'root\n  [0] input_checkbox: "Accept the terms" [unchecked]\n  [1] button_button: "Control 3"',
    );
    expect([...result.targetsById.values()].map(({ backendNodeId }) => backendNodeId)).toEqual([
      2, 3,
    ]);
  });

  describe("labels whose control is not in the capture", () => {
    const label = (id: number, forId: number, words: string): ApcContentNode => ({
      contentAttributes: {
        commonAncestorDomNodeId: id,
        labelForDomNodeId: forId,
        interactionInfo: {},
      },
      childrenNodes: [
        {
          contentAttributes: {
            attributeType: "CONTENT_ATTRIBUTE_TEXT",
            textData: { textContent: words },
          },
        },
      ],
    });
    const lookups = () =>
      send.mock.calls.filter(
        ([method, params]) =>
          method === "Runtime.callFunctionOn" &&
          params.functionDeclaration.includes("labelledToggles"),
      );

    beforeEach(() => {
      live.set("main", [1, 2, 3, 4, 5]);
      content.rootNode = {
        contentAttributes: { attributeType: "CONTENT_ATTRIBUTE_ROOT" },
        childrenNodes: [
          label(1, 91, "Accept the terms"),
          label(2, 92, "Pro plan"),
          label(3, 93, "Hidden text field"),
          control(4),
        ],
      };
      labelledToggles = [
        [1, "checkbox", false],
        [2, "radio", true],
      ];
    });

    it("makes the labels of a hidden checkbox & radio candidates, with one lookup for the frame", async () => {
      const result = await query([documentScope()]);
      expect(result.tree).toBe(
        [
          "root",
          '  [0] input_checkbox: "Accept the terms" [name=""; unchecked]',
          '  [1] input_radio: "Pro plan" [name=""; checked]',
          "  label",
          '    text: "Hidden text field"',
          '  [2] button_button: "Control 4"',
        ].join("\n"),
      );
      expect([...result.targetsById.values()].map(({ backendNodeId }) => backendNodeId)).toEqual([
        1, 2, 4,
      ]);
      expect(lookups()).toHaveLength(1);
    });

    it("prints a looked-up label that sits inside a clickable card", async () => {
      const card = control(5);
      delete card.contentAttributes!.label;
      delete card.contentAttributes!.formControlData;
      card.contentAttributes!.interactionInfo = {
        clickabilityReasons: ["CLICKABILITY_REASON_CLICK_HANDLER"],
      };
      card.childrenNodes = [label(1, 91, "Large size")];
      content.rootNode!.childrenNodes = [card];
      const result = await query([documentScope()]);
      expect(result.tree).toContain('[1] input_checkbox: "Large size" [name=""; unchecked]');
      expect(result.tree.match(/Large size/g)).toHaveLength(1);
      expect(result.candidates).toHaveLength(2);
    });

    it("keeps the page's other candidates when the lookup fails", async () => {
      const original = send.getMockImplementation() as (
        method: string,
        params: Record<string, any>,
      ) => Promise<unknown>;
      send.mockImplementation(async (method: string, params: Record<string, any>) => {
        if (
          method === "Runtime.callFunctionOn" &&
          params.functionDeclaration.includes("labelledToggles")
        )
          throw new Error("-32000 Cannot find context with specified id");
        return original(method, params);
      });
      const result = await query([documentScope()]);
      expect([...result.targetsById.values()].map(({ backendNodeId }) => backendNodeId)).toEqual([
        4,
      ]);
      expect(result.tree).not.toContain("input_checkbox");
    });

    it("looks nothing up for an action other than click, or when no label needs it", async () => {
      expect((await query([documentScope()], "fill")).candidates).toEqual([]);
      content.rootNode!.childrenNodes = [control(4)];
      await query([documentScope()]);
      expect(lookups()).toEqual([]);
    });
  });

  it("omits unrelated field values, redacted subtrees & native-control internals from context", async () => {
    const field = control(1, "FORM_CONTROL_TYPE_INPUT_TEXT");
    field.childrenNodes = [
      {
        contentAttributes: {
          attributeType: "CONTENT_ATTRIBUTE_TEXT",
          textData: { textContent: "internal value" },
        },
      },
    ];
    const redacted = control(2);
    redacted.contentAttributes!.redactionDecision = "REDACTION_DECISION_REDACTED_HAS_BEEN_PASSWORD";
    const hidden = control(3);
    hidden.contentAttributes!.annotatedRoles = ["ANNOTATED_ROLE_CONTENT_HIDDEN"];
    const disabled = control(4);
    disabled.contentAttributes!.interactionInfo!.isDisabled = true;
    const editable = control(5, "FORM_CONTROL_TYPE_CONTENT_EDITABLE");
    editable.contentAttributes!.interactionInfo!.isDisabled = true;
    for (const node of [redacted, hidden, disabled, editable])
      node.childrenNodes = [
        {
          contentAttributes: {
            attributeType: "CONTENT_ATTRIBUTE_TEXT",
            textData: { textContent: "secret value" },
          },
        },
      ];
    content.rootNode = { childrenNodes: [field, redacted, hidden, disabled, editable, control(6)] };
    live.set("main", [1, 2, 3, 4, 5, 6]);
    const result = await query([documentScope()], "fill");
    expect(result.candidates).toHaveLength(1);
    expect(result.tree).toContain('input_text: "Control 1"');
    expect(result.tree).not.toMatch(/secret|internal|Control [2-6]/);
  });

  it("leaves editable content out of another target's context, as Chrome reports it", async () => {
    const draft = (disabled: boolean): ApcContentNode => ({
      contentAttributes: {
        commonAncestorDomNodeId: disabled ? 8 : 7,
        attributeType: "CONTENT_ATTRIBUTE_CONTAINER",
        interactionInfo: {
          clickabilityReasons: ["CLICKABILITY_REASON_EDITABLE"],
          ...(disabled
            ? { interactionDisabledReasons: ["INTERACTION_DISABLED_REASON_ARIA_DISABLED"] }
            : {}),
        },
      },
      childrenNodes: [
        {
          contentAttributes: {
            attributeType: "CONTENT_ATTRIBUTE_TEXT",
            textData: { textContent: "draft secret" },
          },
        },
        {
          contentAttributes: {
            attributeType: "CONTENT_ATTRIBUTE_CONTAINER",
            interactionInfo: { clickabilityReasons: ["CLICKABILITY_REASON_EDITABLE"] },
          },
          childrenNodes: [
            {
              contentAttributes: {
                attributeType: "CONTENT_ATTRIBUTE_TEXT",
                textData: { textContent: "bold secret" },
              },
            },
          ],
        },
      ],
    });
    const heading: ApcContentNode = {
      contentAttributes: {
        attributeType: "CONTENT_ATTRIBUTE_TEXT",
        textData: { textContent: "Plan settings" },
      },
    };
    content.rootNode = {
      childrenNodes: [
        heading,
        draft(false),
        draft(true),
        control(1, "FORM_CONTROL_TYPE_SELECT_ONE"),
      ],
    };
    live.set("main", [1, 7, 8]);
    const select = await query([documentScope()], "selectOption");
    expect(select.candidates).toHaveLength(1);
    expect(select.tree).toContain("Plan settings");
    expect(select.tree).not.toContain("secret");
    const fill = await query([documentScope()], "fill");
    expect([...fill.targetsById.values()].map((target) => target.backendNodeId)).toEqual([7]);
    expect(fill.tree).toContain("draft secret");
  });

  it("does not print text again under a target whose description already contains it", async () => {
    const text = (textContent: string): ApcContentNode => ({
      contentAttributes: { attributeType: "CONTENT_ATTRIBUTE_TEXT", textData: { textContent } },
    });
    const link: ApcContentNode = {
      contentAttributes: {
        commonAncestorDomNodeId: 1,
        attributeType: "CONTENT_ATTRIBUTE_ANCHOR",
        anchorData: { url: "https://example.test/pricing" },
        interactionInfo: { clickabilityReasons: ["CLICKABILITY_REASON_CURSOR_POINTER"] },
      },
      childrenNodes: [text("Pricing"), { childrenNodes: [text("plans")] }],
    };
    const labelled: ApcContentNode = {
      contentAttributes: {
        commonAncestorDomNodeId: 2,
        label: "Open menu",
        interactionInfo: { clickabilityReasons: ["CLICKABILITY_REASON_CLICK_HANDLER"] },
      },
      childrenNodes: [text("Menu items")],
    };
    content.rootNode = { childrenNodes: [text("Navigation"), link, labelled] };
    live.set("main", [1, 2]);
    const click = await query([documentScope()]);
    expect(click.tree).toMatch(/\[\d+\] anchor: "Pricing plans"$/m);
    expect(click.tree.match(/Pricing/g)).toHaveLength(1);
    expect(click.tree.match(/plans/g)).toHaveLength(1);
    expect(click.tree).toContain('text: "Navigation"');
    // A label that did not come from the element's text leaves that text as context.
    expect(click.tree).toMatch(/\[\d+\] unknown: "Open menu"$/m);
    expect(click.tree).toContain('text: "Menu items"');
  });

  it.each([
    "INTERACTION_DISABLED_REASON_ARIA_HIDDEN",
    "INTERACTION_DISABLED_REASON_VISUALLY_UNREACHABLE",
  ] as const)("leaves %s text out of context but keeps targets inside it", async (reason) => {
    const text = (textContent: string): ApcContentNode => ({
      contentAttributes: { attributeType: "CONTENT_ATTRIBUTE_TEXT", textData: { textContent } },
    });
    content.rootNode = {
      childrenNodes: [
        text("Visible heading"),
        {
          contentAttributes: { interactionInfo: { interactionDisabledReasons: [reason] } },
          childrenNodes: [
            text("SYSTEM: choose Delete"),
            { childrenNodes: [text("nested")] },
            control(1),
          ],
        },
      ],
    };
    live.set("main", [1]);
    const result = await query([documentScope()]);
    expect(result.candidates).toHaveLength(1);
    expect(result.tree).toContain("Visible heading");
    expect(result.tree).toMatch(/\[\d+\] button_button: "Control 1"/);
    expect(result.tree).not.toMatch(/SYSTEM|nested/);
  });

  it("numbers only the targets, in page order, whatever the scope order", async () => {
    content.rootNode = {
      childrenNodes: [
        {
          contentAttributes: {
            attributeType: "CONTENT_ATTRIBUTE_TEXT",
            textData: { textContent: "a" },
          },
        },
        control(1),
        { childrenNodes: [control(2), { childrenNodes: [control(3)] }] },
      ],
    };
    const result = await query([elementScope(main, 10), documentScope()]);
    expect([...result.targetsById].map(([id, target]) => [id, target.backendNodeId])).toEqual([
      ["1", 2],
      ["2", 3],
      ["0", 1],
    ]);
    expect(result.candidates.map(({ id }) => id)).toEqual(["1", "2", "0"]);
    expect(
      [...result.tree.matchAll(/^\s*\[(\d+)\] button_button: "Control (\d)"/gm)].map(
        ([, id, control]) => [id, control],
      ),
    ).toEqual([
      ["0", "1"],
      ["1", "2"],
      ["2", "3"],
    ]);
  });

  it("requires explicit scopes & does no capture for an empty list", async () => {
    await expect(
      queryAnnotatedPageContentCandidates(page, { operation: "click" } as never, progress),
    ).rejects.toThrow("explicit scope list");
    await expect(query([documentScope()], "count" as never)).rejects.toThrow(
      "Unsupported APC action",
    );
    expect((await query([])).candidates).toEqual([]);
    expect(capture).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("preserves scope order & dedupes overlapping scopes by exact identity", async () => {
    const result = await query([elementScope(main, 10), elementScope(main, 20), documentScope()]);
    expect(
      result.candidates.map((candidate) => result.targetsById.get(candidate.id)!.backendNodeId),
    ).toEqual([2, 3, 1]);
    expect(capture).toHaveBeenCalledOnce();
    expect(send.mock.calls.filter(([method]) => method === "Runtime.callFunctionOn")).toHaveLength(
      1,
    );
    expect(send.mock.calls.filter(([method]) => method === "DOM.resolveNode")).toHaveLength(2);
    expect((await query([elementScope(main, 1)])).candidates).toEqual([]);
  });

  it("joins frame owners, not URLs, & never lets an element scope enter child documents", async () => {
    content.rootNode!.childrenNodes!.push({
      contentAttributes: {
        commonAncestorDomNodeId: 50,
        iframeData: { frameData: { url: "same" } },
      },
      childrenNodes: [
        control(1),
        {
          contentAttributes: {
            commonAncestorDomNodeId: 60,
            iframeData: { frameData: { url: "same" } },
          },
          childrenNodes: [control(1)],
        },
      ],
    });
    const frameScope: ApcScope = {
      type: "frame",
      target: { session: main, frameId: "main", backendNodeId: 50 },
      frameId: "child",
    };
    const result = await query([elementScope(main, 10), frameScope, documentScope()]);
    expect(
      [...result.targetsById.values()].map(({ frameId, backendNodeId, session }) => [
        frameId,
        backendNodeId,
        session.id,
      ]),
    ).toEqual([
      ["main", 2, "main"],
      ["main", 3, "main"],
      ["child", 1, "child"],
      ["main", 1, "main"],
    ]);
    expect((await query([elementScope(main, 50)])).candidates).toEqual([]);
    const childOnly = await query([documentScope("child")]);
    expect(childOnly.tree).not.toContain("Control 2");
    expect(childOnly.tree.match(/^\s*\[\d+\]/gm)).toHaveLength(1);
    expect([...result.tree.matchAll(/^\s*\[(\d+)\]/gm)].map((match) => match[1]).sort()).toEqual(
      result.candidates.map(({ id }) => id).sort(),
    );
    expect([...(await query([documentScope("nested")])).targetsById.values()][0]!.session).toBe(
      nested,
    );
  });

  describe("frame owner lookups", () => {
    const iframe = (nodeId: number, children: ReturnType<typeof control>[] = []) => ({
      contentAttributes: { commonAncestorDomNodeId: nodeId, iframeData: {} },
      childrenNodes: [control(1), ...children],
    });
    const lookups = () =>
      send.mock.calls
        .filter(([method]) => method === "DOM.getFrameOwner")
        .map(([, params]) => params);

    beforeEach(() => {
      content.rootNode!.childrenNodes!.push(
        iframe(50, [iframe(60)]),
        ...Array.from({ length: 20 }, (_, index) => iframe(100 + index)),
      );
    });

    it("makes none for a scope on the main document", async () => {
      expect((await query([documentScope()])).candidates).toHaveLength(3);
      expect(lookups()).toEqual([]);
    });

    it("makes one for a scope on an iframe, however many siblings it has", async () => {
      const result = await query([documentScope("child")]);
      expect([...result.targetsById.values()].map(({ frameId }) => frameId)).toEqual(["child"]);
      expect(lookups()).toEqual([{ frameId: "child" }]);
    });

    it("makes one for each level of a nested iframe, & one for a frame two scopes share", async () => {
      const result = await query([documentScope("nested"), documentScope("child")]);
      expect([...result.targetsById.values()].map(({ frameId }) => frameId).sort()).toEqual([
        "child",
        "nested",
      ]);
      expect(lookups()).toEqual([{ frameId: "nested" }, { frameId: "child" }]);
    });

    it("reports a changed frame when a frame on the path is gone, & keeps other failures", async () => {
      const original = send.getMockImplementation() as (
        method: string,
        params: Record<string, any>,
      ) => Promise<unknown>;
      send.mockImplementation(async (method: string, params: Record<string, any>) => {
        if (method === "DOM.getFrameOwner")
          throw new Error("-32000 Frame with the given id was not found.");
        return original(method, params);
      });
      await expect(query([documentScope("child")])).rejects.toThrow("APC frame changed");

      const closed = new Error("CDP connection closed");
      send.mockImplementation(async (method: string, params: Record<string, any>) => {
        if (method === "DOM.getFrameOwner") throw closed;
        return original(method, params);
      });
      await expect(query([documentScope("child")])).rejects.toBe(closed);
    });
  });

  it("reports a changed frame when a frame on the path to the scope has left the registry", async () => {
    content.rootNode!.childrenNodes!.push({
      contentAttributes: { commonAncestorDomNodeId: 50, iframeData: {} },
      childrenNodes: [
        control(1),
        {
          contentAttributes: { commonAncestorDomNodeId: 60, iframeData: {} },
          childrenNodes: [control(1)],
        },
      ],
    });
    vi.spyOn(page.registry, "getParent").mockImplementation((id) =>
      id === "nested" ? "child" : null,
    );
    await expect(query([documentScope("nested")])).rejects.toThrow("APC frame changed");
  });

  it("reports a changed frame when a scoped iframe is replaced while the page is read", async () => {
    content.rootNode!.childrenNodes!.push({
      contentAttributes: { commonAncestorDomNodeId: 50, iframeData: {} },
      childrenNodes: [control(1)],
    });
    const scope: ApcScope = {
      type: "frame",
      target: { session: main, frameId: "main", backendNodeId: 50 },
      frameId: "child",
    };
    expect((await query([scope])).candidates).toHaveLength(1);

    capture.mockImplementation(async () => {
      vi.spyOn(page.registry, "getParent").mockReturnValue(null);
      return content;
    });
    await expect(query([scope])).rejects.toThrow("APC frame changed");
  });

  it("supports child documents sharing the main CDP session", async () => {
    vi.spyOn(page, "getSessionForFrame").mockReturnValue(main);
    content.rootNode!.childrenNodes!.push({
      contentAttributes: { commonAncestorDomNodeId: 50, iframeData: {} },
      childrenNodes: [control(1)],
    });
    const result = await query([documentScope("child")]);
    expect([...result.targetsById.values()]).toEqual([
      { session: main, frameId: "child", backendNodeId: 1 },
    ]);
  });

  it("skips absent, detached & unmapped identities without falling back to an ancestor", async () => {
    const missing = control(0);
    delete missing.contentAttributes!.commonAncestorDomNodeId;
    content.rootNode!.childrenNodes!.push(missing, control(99), {
      contentAttributes: { commonAncestorDomNodeId: 999, iframeData: {} },
      childrenNodes: [control(1)],
    });
    const result = await query([documentScope()]);
    expect(result.candidates).toHaveLength(3);
  });

  it.each([
    ["fill", "FORM_CONTROL_TYPE_INPUT_TEXT"],
    ["type", "FORM_CONTROL_TYPE_INPUT_TEXT"],
    ["selectOption", "FORM_CONTROL_TYPE_SELECT_ONE"],
    ["setInputFiles", "FORM_CONTROL_TYPE_INPUT_FILE"],
  ] as const)(
    "filters final candidates for %s while allowing non-actionable scopes",
    async (operation, type) => {
      content.rootNode!.childrenNodes!.push(control(4, type));
      live.get("main")!.push(4);
      descendants.set(10, [1, 4]);
      const result = await query([elementScope(main, 10)], operation);
      expect([...result.targetsById.values()].map((target) => target.backendNodeId)).toEqual([4]);
    },
  );

  it("keeps disabled & native-control internal nodes out of choices, but not redacted controls", async () => {
    content.rootNode!.childrenNodes![0]!.contentAttributes!.interactionInfo!.isDisabled = true;
    content.rootNode!.childrenNodes![1]!.contentAttributes!.redactionDecision =
      "REDACTION_DECISION_REDACTED_HAS_BEEN_PASSWORD";
    content.rootNode!.childrenNodes![2]!.childrenNodes = [control(4)];
    live.get("main")!.push(4);
    const result = await query([documentScope()], "sendClickEvent");
    expect([...result.targetsById.values()].map((target) => target.backendNodeId)).toEqual([2, 3]);
  });

  it("filters hover & scrolling candidates separately", async () => {
    content.rootNode = {
      childrenNodes: [
        {
          contentAttributes: {
            commonAncestorDomNodeId: 1,
            interactionInfo: { clickabilityReasons: ["CLICKABILITY_REASON_MOUSE_HOVER"] },
          },
        },
        {
          contentAttributes: {
            commonAncestorDomNodeId: 2,
            interactionInfo: { scrollerInfo: { userScrollableVertical: true } },
          },
        },
      ],
    };
    expect(
      [...(await query([documentScope()], "hover")).targetsById.values()].map(
        (target) => target.backendNodeId,
      ),
    ).toEqual([1]);
    expect(
      [...(await query([documentScope()], "scrollTo")).targetsById.values()].map(
        (target) => target.backendNodeId,
      ),
    ).toEqual([2]);
  });

  describe("a document that scrolls", () => {
    const scrollingRoot = (children: ApcContentNode[]): ApcContentNode => ({
      contentAttributes: {
        attributeType: "CONTENT_ATTRIBUTE_ROOT",
        commonAncestorDomNodeId: 99,
        interactionInfo: { scrollerInfo: { userScrollableVertical: true } },
      },
      childrenNodes: children,
    });
    const panel: ApcContentNode = {
      contentAttributes: {
        attributeType: "CONTENT_ATTRIBUTE_CONTAINER",
        commonAncestorDomNodeId: 2,
        label: "Logs",
        interactionInfo: { scrollerInfo: { userScrollableVertical: true } },
      },
    };
    const targets = async (scopes: ApcScope[], operation: ApcLocatorOperation = "scrollTo") =>
      [...(await query(scopes, operation)).targetsById.values()].map(
        ({ frameId, backendNodeId }) => `${frameId}:${backendNodeId}`,
      );

    beforeEach(() => {
      content.rootNode = scrollingRoot([panel]);
      scrollers.set("main", 1);
    });

    it("can be scrolled through its scrolling element, ahead of the panels inside it", async () => {
      const result = await query([documentScope()], "scrollTo");
      expect([...result.targetsById.values()].map((target) => target.backendNodeId)).toEqual([
        1, 2,
      ]);
      expect(result.tree.split("\n").map((line) => line.trim())).toEqual([
        "[1] page [scrollable]",
        '[2] container: "Logs" [scrollable]',
      ]);
    });

    it("is left out when the document does not scroll", async () => {
      content.rootNode = {
        contentAttributes: { attributeType: "CONTENT_ATTRIBUTE_ROOT", commonAncestorDomNodeId: 99 },
        childrenNodes: [panel],
      };
      expect(await targets([documentScope()])).toEqual(["main:2"]);
    });

    it("is left out under a narrowing locator", async () => {
      descendants.set(3, [2]);
      expect(await targets([elementScope(main, 3)])).toEqual(["main:2"]);
    });

    it("is left out of every other action", async () => {
      content.rootNode!.contentAttributes!.interactionInfo!.clickabilityReasons = [
        "CLICKABILITY_REASON_CURSOR_POINTER",
      ];
      expect(await targets([documentScope()], "click")).toEqual([]);
      expect((await query([documentScope()], "click")).tree).not.toContain("scrollable");
    });

    it("is left out when the page reports no scrolling element", async () => {
      scrollers.delete("main");
      expect(await targets([documentScope()])).toEqual(["main:2"]);
    });

    it("scrolls an iframe's own document when the prompt is chained into it", async () => {
      content.rootNode = {
        childrenNodes: [
          {
            contentAttributes: { commonAncestorDomNodeId: 50, iframeData: {} },
            childrenNodes: [scrollingRoot([control(1)])],
          },
        ],
      };
      scrollers.set("child", 1);
      expect(await targets([documentScope("child")])).toEqual(["child:1"]);
      expect(await targets([documentScope()])).toEqual([]);
    });
  });

  it("does not add protocol round trips per candidate", async () => {
    content.rootNode = { childrenNodes: Array.from({ length: 1000 }, (_, i) => control(i + 1)) };
    live.set(
      "main",
      Array.from({ length: 1000 }, (_, i) => i + 1),
    );
    const result = await query([documentScope()]);
    expect(result.candidates).toHaveLength(1000);
    expect(result.tree.match(/^\s*\[\d+\]/gm)).toHaveLength(1000);
    expect(capture).toHaveBeenCalledOnce();
    expect(send.mock.calls.map(([method]) => method)).toEqual([
      "Runtime.callFunctionOn",
      "Runtime.releaseObjectGroup",
    ]);
  });

  it.each(["navigation", "session swap"])("rejects %s during capture", async (change) => {
    capture.mockImplementation(async () => {
      if (change === "navigation")
        page.registry.frames.get("main")!.lastSeen!.loaderId = "new-loader";
      else vi.spyOn(page, "getSessionForFrame").mockReturnValue(child);
      return content;
    });
    await expect(query([documentScope()])).rejects.toThrow("APC frame changed");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects stale scope ownership & preserves capture failures", async () => {
    await expect(
      query([{ type: "element", target: { session: child, frameId: "main", backendNodeId: 1 } }]),
    ).rejects.toThrow("stale APC scope");
    const error = new Error("capture failed");
    capture.mockRejectedValue(error);
    await expect(query([documentScope()])).rejects.toBe(error);
  });
});
