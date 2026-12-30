// Which registry methods a callback batch may call through its bridge.
import { StagehandMethods } from "@browserbasehq/stagehand-protocol/schema-registry";

type BridgePolicy = "allow" | "deny";

// Whether a batch may call each registry method through its bridge. Typed over every registry
// key, so adding a method fails typecheck until it is given a policy here.
const BRIDGE_METHOD_POLICY = {
  // A batch never manages the client's lifecycle or nests batches.
  stagehandInit: "deny",
  stagehandClose: "deny",
  stagehandCallbackBatch: "deny",
  stagehandAct: "allow",
  stagehandObserve: "allow",
  stagehandExtract: "allow",
  stagehandMetrics: "allow",
  // Sent by the extension to the host, never routed by the extension.
  browserbaseRequest: "deny",
  llmGenerate: "deny",
  decisionRequest: "deny",
  contextPages: "allow",
  contextNewPage: "allow",
  contextActivePage: "allow",
  contextSetActivePage: "allow",
  contextAddInitScript: "allow",
  contextSetExtraHTTPHeaders: "allow",
  contextGetDomainPolicy: "allow",
  // The domain policy is the SDK user's limit on where a batch may go, so a batch cannot change it.
  contextSetDomainPolicy: "deny",
  contextCookies: "allow",
  contextAddCookies: "allow",
  contextClearCookies: "allow",
  contextClipboardReadText: "allow",
  contextClipboardWriteText: "allow",
  contextClipboardClear: "allow",
  contextClipboardPaste: "allow",
  contextClipboardCopy: "allow",
  contextClipboardCut: "allow",
  pageGoto: "allow",
  pageUrl: "allow",
  pageTitle: "allow",
  pageClose: "allow",
  pageReload: "allow",
  pageGoBack: "allow",
  pageGoForward: "allow",
  pageClick: "allow",
  pageHover: "allow",
  pageScroll: "allow",
  pageDragAndDrop: "allow",
  pageType: "allow",
  pageKeyPress: "allow",
  pageEvaluate: "allow",
  pageAddInitScript: "allow",
  // Batches have no notification channel, so they cannot hold event subscriptions.
  pageOn: "deny",
  pageOff: "deny",
  pageSetExtraHTTPHeaders: "allow",
  pageScreenshot: "allow",
  pagePDF: "allow",
  pageSnapshot: "allow",
  pageSetViewportSize: "allow",
  pageWaitForLoadState: "allow",
  pageWaitForTimeout: "allow",
  pageWaitForSelector: "allow",
  pageWaitForFunction: "allow",
  pageWebMCPTools: "allow",
  pageWebMCPInvokeTool: "allow",
  pageWebMCPInvocationResult: "allow",
  pageWebMCPCancelInvocation: "allow",
  locatorClick: "allow",
  locatorFill: "allow",
  locatorHover: "allow",
  locatorCount: "allow",
  locatorIsChecked: "allow",
  locatorInputValue: "allow",
  locatorIsVisible: "allow",
  locatorInnerText: "allow",
  locatorInnerHtml: "allow",
  locatorTextContent: "allow",
  locatorScrollTo: "allow",
  locatorCentroid: "allow",
  locatorHighlight: "allow",
  locatorSendClickEvent: "allow",
  locatorType: "allow",
  locatorSelectOption: "allow",
  locatorSetInputFiles: "allow",
  responseBody: "allow",
  responseAllHeaders: "allow",
  responseHeadersArray: "allow",
  responseSecurityDetails: "allow",
  responseServerAddr: "allow",
  responseFinished: "allow",
  requestPostData: "allow",
  responseRequest: "allow",
} as const satisfies Record<keyof typeof StagehandMethods, BridgePolicy>;

const BRIDGE_ALLOWED_METHODS: ReadonlySet<string> = new Set(
  (Object.keys(BRIDGE_METHOD_POLICY) as Array<keyof typeof BRIDGE_METHOD_POLICY>)
    .filter((key) => BRIDGE_METHOD_POLICY[key] === "allow")
    .map((key) => StagehandMethods[key].name),
);

/** Throws unless a batch may call `method` through its bridge. Unknown methods are denied. */
export function assertBridgeAllows(method: unknown): void {
  if (typeof method !== "string" || !BRIDGE_ALLOWED_METHODS.has(method)) {
    throw new Error(`${String(method)} is not available inside callback batches`);
  }
}
