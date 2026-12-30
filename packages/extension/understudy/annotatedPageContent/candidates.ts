import type { Progress } from "../progress.js";
import {
  classifyActions,
  isDisabled,
  isHiddenFromView,
  isLeafControl,
  isPointerBlocked,
  ownsContent,
  isRedacted,
  type ApcAction,
} from "./actions.js";
import type { AnnotatedPageContent } from "./decode.js";
import { collapseWhitespace, describeApcNode } from "./describe.js";
import type { ApcAttributes, ApcContentNode, ApcFrameData } from "./types.js";

export type PreparedApcDocument = {
  /** Capture-local identity, not a CDP frame ID. */
  id: string;
  data?: ApcFrameData;
  /** The iframe element belongs to the parent document. */
  owner?: PreparedApcNode;
};

export type PreparedApcNode = {
  source: ApcContentNode;
  document: PreparedApcDocument;
  parent?: PreparedApcNode;
  internal: boolean;
  /** Left out of another target's context, along with its descendants. */
  ownsContent: boolean;
  actions: readonly ApcAction[];
  description: string;
  /** The ancestor whose description already contains this node's text. */
  labelSource?: PreparedApcNode;
  /** Chrome's label for the node, unless its visible text is used in its place. */
  label?: string;
  /** The checkbox or radio a label is clicked in place of, when a pointer cannot reach it. */
  controlAttributes?: ApcAttributes;
  /** A reachable label whose control Chrome left out of the page content. */
  missingControl?: true;
};

/** What the page says a label's control is, when Chrome's page content leaves the control out. */
export type LabelToggle = {
  type: "checkbox" | "radio";
  checked: boolean;
  fieldName: string;
  accessibleName: string;
};

/**
 * A page can put a whole document in `title` or `aria-label`. Past this length, a node that
 * also has visible text is described by that text, unless the text is only a glyph.
 */
const OVERSIZED_LABEL = 200;
const SHORTEST_USABLE_TEXT = 3;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Counted as a reader sees it: a flag or family emoji is one glyph, though many code units. */
function isUsableText(value: string): boolean {
  let count = 0;
  for (const _ of graphemes.segment(value)) if (++count >= SHORTEST_USABLE_TEXT) return true;
  return false;
}

export type PreparedApcContent = {
  nodes: readonly PreparedApcNode[];
  documents: readonly PreparedApcDocument[];
};

/** Nodes with their actions, before their text & descriptions are worked out. */
export type CollectedApcContent = PreparedApcContent & {
  parents: readonly (number | undefined)[];
  labels: ReadonlyMap<string, readonly number[]>;
};

const textBoundaries = new Set<string | number>([
  "CONTENT_ATTRIBUTE_ROOT",
  "CONTENT_ATTRIBUTE_IFRAME",
  "CONTENT_ATTRIBUTE_FORM",
  "CONTENT_ATTRIBUTE_FORM_CONTROL",
  "CONTENT_ATTRIBUTE_TABLE",
  "CONTENT_ATTRIBUTE_ORDERED_LIST",
  "CONTENT_ATTRIBUTE_UNORDERED_LIST",
]);

export function prepareAnnotatedPageContent(
  content: AnnotatedPageContent,
  progress: Progress,
): PreparedApcContent {
  return describeAnnotatedPageContent(collectAnnotatedPageContent(content, progress), progress);
}

export function collectAnnotatedPageContent(
  content: AnnotatedPageContent,
  progress: Progress,
): CollectedApcContent {
  progress.throwIfStopped();
  const nodes: PreparedApcNode[] = [];
  const documents: PreparedApcDocument[] = [];
  if (!content.rootNode) return { nodes, documents, parents: [], labels: new Map() };
  const document: PreparedApcDocument = { id: "document-1", data: content.mainFrameData };
  documents.push(document);
  const parents: (number | undefined)[] = [];
  const labels = new Map<string, number[]>();
  const byDomNodeId = new Map<string, number>();
  const pending = [
    {
      source: content.rootNode,
      document,
      parent: undefined as number | undefined,
      internal: false,
    },
  ];
  while (pending.length) {
    progress.throwIfStopped();
    const item = pending.pop()!;
    const attributes = item.source.contentAttributes;
    const redacted = isRedacted(attributes);
    if (
      (redacted && !isLeafControl(attributes)) ||
      attributes?.iframeData?.redactedFrameMetadata ||
      attributes?.annotatedRoles?.includes("ANNOTATED_ROLE_CONTENT_HIDDEN")
    )
      continue;
    const index = nodes.length;
    const node: PreparedApcNode = {
      source: item.source,
      document: item.document,
      parent: item.parent === undefined ? undefined : nodes[item.parent],
      internal: item.internal,
      ownsContent: ownsContent(attributes),
      actions: item.internal ? [] : classifyActions(attributes),
      description: "",
    };
    nodes.push(node);
    parents.push(item.parent);
    if (!item.internal && attributes?.commonAncestorDomNodeId !== undefined)
      byDomNodeId.set(`${item.document.id}:${attributes.commonAncestorDomNodeId}`, index);
    if (!item.internal && attributes?.labelForDomNodeId !== undefined) {
      const key = `${item.document.id}:${attributes.labelForDomNodeId}`;
      const matches = labels.get(key) ?? [];
      matches.push(index);
      labels.set(key, matches);
    }
    let childDocument = item.document;
    if (attributes?.iframeData || attributes?.attributeType === "CONTENT_ATTRIBUTE_IFRAME") {
      childDocument = {
        id: `document-${documents.length + 1}`,
        data: attributes.iframeData?.frameData,
        owner: node,
      };
      documents.push(childDocument);
    }
    const internal = item.internal || isLeafControl(attributes);
    // A redacted control's descendants render its value.
    const children = redacted ? [] : (item.source.childrenNodes ?? []);
    for (let i = children.length - 1; i >= 0; i--)
      pending.push({ source: children[i]!, document: childDocument, parent: index, internal });
  }

  for (const [key, indices] of labels) {
    const control = nodes[byDomNodeId.get(key) ?? -1];
    if (control && (control.actions.length || !isUnreachableToggle(control))) continue;
    for (const index of indices) {
      const label = nodes[index]!;
      const attributes = label.source.contentAttributes!;
      if (
        (label.actions.length && !label.actions.includes("click")) ||
        !attributes.interactionInfo ||
        isDisabled(attributes) ||
        isPointerBlocked(attributes) ||
        isHiddenFromView(attributes)
      )
        continue;
      if (!control) {
        label.missingControl = true;
        continue;
      }
      if (!label.actions.length) label.actions = ["click"];
      label.controlAttributes = control.source.contentAttributes;
    }
  }
  return { nodes, documents, parents, labels };
}

/**
 * Works out each node's text & description. A label is described as the control it is clicked
 * in place of only for a click, the one action that reaches the control through it.
 */
export function describeAnnotatedPageContent(
  { nodes, documents, parents, labels }: CollectedApcContent,
  progress: Progress,
  options: { action?: ApcAction; toggles?: ReadonlyMap<PreparedApcNode, LabelToggle> } = {},
): PreparedApcContent {
  progress.throwIfStopped();
  for (const [label, toggle] of options.toggles ?? []) {
    if (!label.missingControl) continue;
    if (!label.actions.length) label.actions = ["click"];
    label.controlAttributes = {
      label: toggle.accessibleName,
      formControlData: {
        formControlType:
          toggle.type === "radio"
            ? "FORM_CONTROL_TYPE_INPUT_RADIO"
            : "FORM_CONTROL_TYPE_INPUT_CHECKBOX",
        isChecked: toggle.checked,
        fieldName: toggle.fieldName,
      },
    };
  }
  const describesControls = options.action === undefined || options.action === "click";

  const text: string[] = [];
  const childText: string[][] = nodes.map(() => []);
  // Whether a node's text came from its children, & whether it passed that text to its parent.
  const fromChildren: boolean[] = [];
  const contributed: boolean[] = [];
  for (let i = nodes.length - 1; i >= 0; i--) {
    progress.throwIfStopped();
    const node = nodes[i]!;
    const attributes = node.source.contentAttributes;
    const rendered =
      attributes?.textData?.textContent ||
      attributes?.svgRootData?.innerText ||
      attributes?.imageData?.imageCaption;
    const fromDescendants = childText[i]!.reverse().join(" ");
    const oversized =
      collapseWhitespace(attributes?.label).length > OVERSIZED_LABEL &&
      isUsableText(collapseWhitespace(rendered || fromDescendants));
    if (attributes?.label && !oversized) node.label = attributes.label;
    const ownText = node.label || rendered;
    text[i] = ownText || fromDescendants;
    fromChildren[i] = !ownText;
    const parent = parents[i];
    contributed[i] =
      parent !== undefined &&
      nodes[parent]!.document === node.document &&
      node.actions.length === 0 &&
      !textBoundaries.has(attributes?.attributeType ?? "") &&
      !(
        attributes &&
        (isDisabled(attributes) || isPointerBlocked(attributes) || isHiddenFromView(attributes))
      ) &&
      !!text[i];
    if (contributed[i]) childText[parent!]!.push(text[i]!);
  }
  const usesChildText: boolean[] = [];
  for (let i = 0; i < nodes.length; i++) {
    progress.throwIfStopped();
    const node = nodes[i]!;
    const attributes = node.source.contentAttributes ?? {};
    const associated = (
      labels.get(`${node.document.id}:${attributes.commonAncestorDomNodeId}`) ?? []
    )
      .map((index) => text[index])
      .filter(Boolean)
      .join(" ");
    // Scroll containers must not inherit an entire document as their label.
    const ownsText =
      node.actions.some((action) => action !== "scroll") ||
      (!!attributes.formControlData &&
        attributes.formControlData.formControlType !== "FORM_CONTROL_TYPE_FIELDSET");
    const own = ownsText && !isRedacted(attributes) ? collapseWhitespace(text[i]) : "";
    // A text control renders its value as content, & the value is already described.
    const fallback = own === collapseWhitespace(attributes.formControlData?.fieldValue) ? "" : own;
    const control = describesControls ? node.controlAttributes : undefined;
    const label =
      collapseWhitespace(node.label) ||
      collapseWhitespace(associated) ||
      fallback ||
      collapseWhitespace(control?.label);
    node.description = describeApcNode(
      control ?? attributes,
      label,
      progress,
      options.action === "scroll",
    );
    usesChildText[i] = fromChildren[i]! && !!fallback && label === fallback;
    const parent = parents[i];
    if (parent !== undefined && contributed[i])
      node.labelSource = usesChildText[parent]
        ? nodes[parent]
        : fromChildren[parent]
          ? nodes[parent]!.labelSource
          : undefined;
  }
  progress.throwIfStopped();
  return { nodes, documents };
}

/** A checkbox or radio that is enabled but out of a pointer's reach. */
function isUnreachableToggle(node: PreparedApcNode): boolean {
  const attributes = node.source.contentAttributes;
  const type = attributes?.formControlData?.formControlType;
  return (
    !!attributes &&
    (type === "FORM_CONTROL_TYPE_INPUT_CHECKBOX" || type === "FORM_CONTROL_TYPE_INPUT_RADIO") &&
    !isDisabled(attributes) &&
    isPointerBlocked(attributes)
  );
}
