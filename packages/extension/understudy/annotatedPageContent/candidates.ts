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
import type { ApcContentNode, ApcFrameData } from "./types.js";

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
};

/**
 * A page can put a whole document in `title` or `aria-label`. Past this length, a node that
 * also has visible text is described by that text.
 */
const OVERSIZED_LABEL = 200;

export type PreparedApcContent = {
  nodes: readonly PreparedApcNode[];
  documents: readonly PreparedApcDocument[];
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
  progress.throwIfStopped();
  const nodes: PreparedApcNode[] = [];
  const documents: PreparedApcDocument[] = [];
  if (!content.rootNode) return { nodes, documents };
  const document: PreparedApcDocument = { id: "document-1", data: content.mainFrameData };
  documents.push(document);
  const parents: (number | undefined)[] = [];
  const labels = new Map<string, number[]>();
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
      !!collapseWhitespace(rendered || fromDescendants) &&
      collapseWhitespace(attributes?.label).length > OVERSIZED_LABEL;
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
    const label = collapseWhitespace(node.label) || collapseWhitespace(associated) || fallback;
    node.description = describeApcNode(attributes, label, progress);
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
