import type { Protocol } from "devtools-protocol";
import { promises as fs } from "fs";
import * as path from "path";
import type { Page as BrowsePage } from "@browserbasehq/stagehand";
import { NodeHtmlMarkdown } from "node-html-markdown";
import {
  ensureInjected,
  getElementObjectId,
  releaseObject,
  evalBb,
  type CDPSession,
} from "./cdp-injected.js";
import { dispatchKeyPress, dispatchTypeText } from "./cdp-keys.js";
import { isRemoteBrowser } from "./cdp-context.js";
import { CURSOR_OVERLAY_SCRIPT } from "./cdp-cursor.js";
import { runNetworkCommand } from "./cdp-network.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type BrowseContext = any;

export type RefMap = {
  xpathMap: Record<string, string>;
  urlMap: Record<string, string>;
};

export function parseRef(selector: string): string | null {
  if (selector.startsWith("@")) {
    const rest = selector.slice(1);
    if (rest.startsWith("[") && rest.endsWith("]")) {
      return rest.slice(1, -1);
    }
    return rest;
  }
  if (
    selector.startsWith("[") &&
    selector.endsWith("]") &&
    /^\[\d+-\d+]$/.test(selector)
  ) {
    return selector.slice(1, -1);
  }
  if (selector.startsWith("ref=")) {
    return selector.slice(4);
  }
  if (/^\d+-\d+$/.test(selector)) {
    return selector;
  }
  return null;
}

type MouseButton = "left" | "right" | "middle";

export interface ElementClickOptions {
  button?: string;
  clickCount?: number;
  force?: boolean;
}

function normalizeMouseButton(button?: string): MouseButton {
  if (button === "right" || button === "middle") {
    return button;
  }
  return "left";
}

function normalizeClickCount(clickCount?: number): number {
  if (!Number.isFinite(clickCount) || !clickCount || clickCount < 1) {
    return 1;
  }
  return Math.floor(clickCount);
}

function buttonMask(b: "left" | "right" | "middle"): number {
  switch (b) {
    case "left":
      return 1;
    case "right":
      return 2;
    case "middle":
      return 4;
    default:
      return 1;
  }
}

/**
 * Wait for a Page.lifecycleEvent matching `targetName`, optionally constrained to
 * a specific loaderId (set after Page.navigate returns). Resolves on first match,
 * rejects on timeout.
 */
function waitForLifecycle(
  s: CDPSession,
  targetName: "init" | "DOMContentLoaded" | "load" | "networkAlmostIdle",
  timeoutMs: number,
  loaderIdRef: { id?: string },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      s.off("Page.lifecycleEvent", onEvt);
      reject(new Error("Navigation timeout"));
    }, timeoutMs);
    const onEvt = (raw: unknown) => {
      const ev = raw as Protocol.Page.LifecycleEventEvent;
      if (loaderIdRef.id && ev.loaderId !== loaderIdRef.id) return;
      if (ev.name !== targetName) return;
      clearTimeout(timer);
      s.off("Page.lifecycleEvent", onEvt);
      resolve();
    };
    s.on("Page.lifecycleEvent", onEvt);
  });
}

async function dispatchOpen(
  s: CDPSession,
  url: string,
  waitUntil: string | undefined,
  timeoutMs: number,
): Promise<void> {
  await s.send("Page.enable", {}).catch(() => {});
  await s
    .send("Page.setLifecycleEventsEnabled", { enabled: true })
    .catch(() => {});
  const wu = (waitUntil ?? "load") as
    | "load"
    | "domcontentloaded"
    | "networkidle";
  const target: "DOMContentLoaded" | "load" | "networkAlmostIdle" =
    wu === "domcontentloaded"
      ? "DOMContentLoaded"
      : wu === "networkidle"
        ? "networkAlmostIdle"
        : "load";

  const loaderIdRef: { id?: string } = {};
  // Subscribe BEFORE navigate so we don't miss the lifecycle event for fast pages.
  const lifecycle = waitForLifecycle(s, target, timeoutMs, loaderIdRef);
  const nav = await s.send<Protocol.Page.NavigateResponse>("Page.navigate", {
    url,
  });
  if (nav.errorText) {
    throw new Error(String(nav.errorText));
  }
  if (nav.loaderId) {
    loaderIdRef.id = nav.loaderId;
  }
  await lifecycle;
}

export type CdpExecuteEnv = {
  context: BrowseContext;
  getRefMap: () => RefMap;
  setRefMap: (m: RefMap) => void;
  resolveSelector: (selector: string) => string;
};

function xpathAtPoint(s: CDPSession, x: number, y: number): Promise<string> {
  return evalBb<string>(s, "xpathAtPoint", `${x}, ${y}`);
}

function dispatchClickSeq(
  s: CDPSession,
  x: number,
  y: number,
  button: "left" | "right" | "middle",
  clickCount: number,
): Array<ReturnType<CDPSession["send"]>> {
  const disp: Array<ReturnType<CDPSession["send"]>> = [];
  disp.push(
    s.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      button: "none",
    } as Protocol.Input.DispatchMouseEventRequest),
  );
  for (let i = 1; i <= clickCount; i++) {
    disp.push(
      s.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button,
        clickCount: i,
      } as Protocol.Input.DispatchMouseEventRequest),
    );
    disp.push(
      s.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button,
        clickCount: i,
      } as Protocol.Input.DispatchMouseEventRequest),
    );
  }
  return disp;
}

export async function executeCdpCommand(
  env: CdpExecuteEnv,
  page: BrowsePage | null,
  pageCdp: CDPSession,
  command: string,
  args: unknown[],
): Promise<unknown> {
  const { context, getRefMap, setRefMap, resolveSelector } = env;
  if (!page && command !== "pages" && command !== "newpage") {
    throw new Error("No active page");
  }

  const isRemote = isRemoteBrowser();

  const ensurePage = () => {
    if (!page) throw new Error("No active page");
    return page;
  };

  switch (command) {
    case "open": {
      const p = page!;
      const [url, waitUntil, timeout] = args as [string, string?, number?];
      const s = p.mainFrame().session as CDPSession;
      await dispatchOpen(s, url, waitUntil, timeout ?? 30000);
      return { url: p.url() };
    }
    case "reload": {
      const p = page!;
      const s = p.mainFrame().session as CDPSession;
      await s.send("Page.enable", {}).catch(() => {});
      await s
        .send("Page.setLifecycleEventsEnabled", { enabled: true })
        .catch(() => {});
      const lifecycle = waitForLifecycle(s, "load", 30000, {});
      await s.send("Page.reload", { ignoreCache: false });
      await lifecycle;
      return { url: p.url() };
    }
    case "back": {
      const p = page!;
      const s = p.mainFrame().session as CDPSession;
      const { entries, currentIndex } =
        await s.send<Protocol.Page.GetNavigationHistoryResponse>(
          "Page.getNavigationHistory",
        );
      const prev = entries[currentIndex - 1];
      if (!prev) {
        return { url: p.url() };
      }
      await s.send("Page.enable", {}).catch(() => {});
      await s
        .send("Page.setLifecycleEventsEnabled", { enabled: true })
        .catch(() => {});
      const lifecycle = waitForLifecycle(s, "load", 30000, {});
      await s.send("Page.navigateToHistoryEntry", { entryId: prev.id });
      await lifecycle;
      return { url: p.url() };
    }
    case "forward": {
      const p = page!;
      const s = p.mainFrame().session as CDPSession;
      const { entries, currentIndex } =
        await s.send<Protocol.Page.GetNavigationHistoryResponse>(
          "Page.getNavigationHistory",
        );
      const next = entries[currentIndex + 1];
      if (!next) {
        return { url: p.url() };
      }
      await s.send("Page.enable", {}).catch(() => {});
      await s
        .send("Page.setLifecycleEventsEnabled", { enabled: true })
        .catch(() => {});
      const lifecycle = waitForLifecycle(s, "load", 30000, {});
      await s.send("Page.navigateToHistoryEntry", { entryId: next.id });
      await lifecycle;
      return { url: p.url() };
    }

    case "click": {
      const s = pageCdp;
      await ensureInjected(s);
      const [selector, opts] = args as [string, ElementClickOptions?];
      const resolved = resolveSelector(selector);
      const count = normalizeClickCount(opts?.clickCount);
      const button = normalizeMouseButton(opts?.button);
      if (opts?.force) {
        for (let i = 0; i < count; i++) {
          await evalBb(
            s,
            "dispatchClick",
            `${JSON.stringify(resolved)}, ${i + 1}`,
          );
        }
        return { clicked: true };
      }
      const a = await evalBb<{
        ok: boolean;
        x?: number;
        y?: number;
        error?: string;
      }>(s, "actionable", JSON.stringify(resolved));
      if (!a || !a.ok) {
        throw new Error("click: " + a.error);
      }
      const ax = (a as { x: number; y: number }).x;
      const ay = (a as { y: number }).y;
      await Promise.all(
        dispatchClickSeq(s, ax, ay, button, count).map((x) => x),
      );
      return { clicked: true };
    }

    case "click_xy": {
      const s = pageCdp;
      const [x, y, opts] = args as [
        number,
        number,
        { button?: string; clickCount?: number; returnXPath?: boolean },
      ];
      const button = (opts?.button as MouseButton) ?? "left";
      const count = opts?.clickCount ?? 1;
      let xp = "";
      if (opts?.returnXPath) {
        await ensureInjected(s);
        try {
          xp = await xpathAtPoint(s, x, y);
        } catch {
          //
        }
      }
      await Promise.all(dispatchClickSeq(s, x, y, button, count).map((p) => p));
      if (opts?.returnXPath) {
        return { clicked: true, xpath: xp };
      }
      return { clicked: true };
    }

    case "hover": {
      const s = pageCdp;
      const [x, y, opts] = args as [number, number, { returnXPath?: boolean }];
      let xp = "";
      if (opts?.returnXPath) {
        await ensureInjected(s);
        try {
          xp = await xpathAtPoint(s, x, y);
        } catch {
          //
        }
      }
      await s.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        button: "none",
      } as Protocol.Input.DispatchMouseEventRequest);
      if (opts?.returnXPath) {
        return { hovered: true, xpath: xp };
      }
      return { hovered: true };
    }

    case "scroll": {
      const s = pageCdp;
      const [x, y, deltaX, deltaY, opts] = args as [
        number,
        number,
        number,
        number,
        { returnXPath?: boolean },
      ];
      let xp = "";
      if (opts?.returnXPath) {
        await ensureInjected(s);
        try {
          xp = await xpathAtPoint(s, x, y);
        } catch {
          //
        }
      }
      await s.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        button: "none",
      } as Protocol.Input.DispatchMouseEventRequest);
      await s.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x,
        y,
        button: "none",
        deltaX,
        deltaY,
      } as Protocol.Input.DispatchMouseEventRequest);
      if (opts?.returnXPath) {
        return { scrolled: true, xpath: xp };
      }
      return { scrolled: true };
    }

    case "drag": {
      const s = pageCdp;
      const [fromX, fromY, toX, toY, opts] = args as [
        number,
        number,
        number,
        number,
        {
          steps?: number;
          delay?: number;
          button?: string;
          returnXPath?: boolean;
        },
      ];
      const button = (opts?.button as MouseButton) ?? "left";
      const steps = Math.max(1, Math.floor(opts?.steps ?? 1));
      const del = Math.max(0, opts?.delay ?? 0);
      const sleep = (ms: number) =>
        new Promise<void>((r) => (ms > 0 ? setTimeout(r, ms) : r()));
      let fromXpath = "";
      let toXpath = "";
      if (opts?.returnXPath) {
        await ensureInjected(s);
        try {
          fromXpath = await xpathAtPoint(s, fromX, fromY);
        } catch {
          //
        }
        try {
          toXpath = await xpathAtPoint(s, toX, toY);
        } catch {
          //
        }
      }
      await s.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: fromX,
        y: fromY,
        button: "none",
      } as Protocol.Input.DispatchMouseEventRequest);
      await s.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: fromX,
        y: fromY,
        button,
        buttons: buttonMask(button),
        clickCount: 1,
      } as Protocol.Input.DispatchMouseEventRequest);
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const mx = fromX + (toX - fromX) * t;
        const my = fromY + (toY - fromY) * t;
        await s.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: mx,
          y: my,
          button,
          buttons: buttonMask(button),
        } as Protocol.Input.DispatchMouseEventRequest);
        if (del) await sleep(del);
      }
      await s.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: toX,
        y: toY,
        button,
        buttons: buttonMask(button),
        clickCount: 1,
      } as Protocol.Input.DispatchMouseEventRequest);
      if (opts?.returnXPath) {
        return {
          dragged: true,
          xpath: fromXpath,
          fromXpath,
          toXpath,
        };
      }
      return { dragged: true };
    }

    case "type": {
      const s = pageCdp;
      const [text, opts] = args as [
        string,
        { delay?: number; mistakes?: boolean },
      ];
      if (!opts?.delay && !opts?.mistakes) {
        await s.send("Input.insertText", { text });
        return { typed: true };
      }
      await dispatchTypeText(s, text, {
        delay: opts?.delay,
        withMistakes: opts?.mistakes,
      });
      return { typed: true };
    }

    case "press": {
      const s = pageCdp;
      const [key] = args as [string];
      await dispatchKeyPress(s, key);
      return { pressed: key };
    }

    case "fill": {
      const s = pageCdp;
      const [selector, value, o] = args as [
        string,
        string,
        { pressEnter?: boolean }?,
      ];
      await ensureInjected(s);
      await evalBb(
        s,
        "fill",
        `${JSON.stringify(resolveSelector(selector))}, ${JSON.stringify(value)}`,
      );
      if (o?.pressEnter) {
        await dispatchKeyPress(s, "Enter");
      }
      return { filled: true, pressedEnter: o?.pressEnter ?? false };
    }

    case "select": {
      const s = pageCdp;
      await ensureInjected(s);
      const [selector, values] = args as [string, string[]];
      const selected = await evalBb<string[]>(
        s,
        "select",
        `${JSON.stringify(resolveSelector(selector))}, ${JSON.stringify(values)}`,
      );
      return { selected };
    }

    case "upload": {
      const s = pageCdp;
      const [selector, filePaths] = args as [string, string[]];
      const resolved = resolveSelector(selector);
      const objectId = await getElementObjectId(s, resolved);
      try {
        if (isRemote) {
          const payloads = await Promise.all(
            filePaths.map(async (p) => {
              const buf = await fs.readFile(p);
              const st = await fs.stat(p);
              return {
                name: path.basename(p),
                mimeType: "application/octet-stream",
                lastModified: Math.floor(st.mtimeMs),
                base64: buf.toString("base64"),
              };
            }),
          );
          const { result: ok } =
            await s.send<Protocol.Runtime.CallFunctionOnResponse>(
              "Runtime.callFunctionOn",
              {
                objectId,
                functionDeclaration: `function(payloads) {
                const el = this;
                if (el.tagName !== 'INPUT' || el.type !== 'file') return false;
                const dt = new DataTransfer();
                for (const p of payloads) {
                  const b = Uint8Array.from(atob(p.base64), c => c.charCodeAt(0));
                  const f = new File([b], p.name, { type: p.mimeType, lastModified: p.lastModified || Date.now() });
                  dt.items.add(f);
                }
                el.files = dt.files;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                return true;
              }`,
                arguments: [{ value: payloads }],
                returnByValue: true,
              },
            );
          if (!ok?.value) {
            throw new Error("Failed to set files on input (remote)");
          }
        } else {
          const files = filePaths.length === 1 ? filePaths[0]! : filePaths;
          await s.send("DOM.setFileInputFiles", { objectId, files });
        }
        return { uploaded: true, files: filePaths };
      } finally {
        await releaseObject(s, objectId);
      }
    }

    case "highlight": {
      const s = pageCdp;
      const [selector, duration] = args as [string, number?];
      const resolved = resolveSelector(selector);
      const ms = duration ?? 2000;
      const objectId = await getElementObjectId(s, resolved);
      try {
        await s.send("Overlay.enable", {}).catch(() => {});
        await s
          .send("DOM.scrollIntoViewIfNeeded", { objectId })
          .catch(() => {});
        await s.send("DOM.enable", {}).catch(() => {});
        let backendNodeId: number | undefined;
        try {
          const { node } = await s.send<{ node: Protocol.DOM.Node }>(
            "DOM.describeNode",
            { objectId },
          );
          backendNodeId = node.backendNodeId as number | undefined;
        } catch {
          backendNodeId = undefined;
        }
        const borderColor = { r: 255, g: 0, b: 0, a: 0.9 };
        const contentColor = { r: 255, g: 200, b: 0, a: 0.2 };
        const highlightConfig = {
          showInfo: false,
          showStyles: false,
          showRulers: false,
          showExtensionLines: false,
          borderColor,
          contentColor,
        } as const;
        const nodeArg = backendNodeId
          ? { backendNodeId }
          : { objectId: objectId! };
        const once = () =>
          s.send("Overlay.highlightNode", { ...nodeArg, highlightConfig });
        await once();
        if (ms > 0) {
          const start = Date.now();
          const tick = Math.min(300, Math.max(100, Math.floor(ms / 50)));
          while (Date.now() - start < ms) {
            await new Promise((r) => setTimeout(r, tick));
            try {
              await once();
            } catch {
              //
            }
          }
        }
        await s.send("Overlay.hideHighlight", {}).catch(() => {});
        return { highlighted: true };
      } finally {
        await releaseObject(s, objectId);
      }
    }

    case "get": {
      const p = page!;
      const s = pageCdp;
      const [what, selector] = args as [string, string?];
      switch (what) {
        case "url":
          return { url: p.url() };
        case "title": {
          const { result } = await s.send<Protocol.Runtime.EvaluateResponse>(
            "Runtime.evaluate",
            { expression: "document.title", returnByValue: true },
          );
          return { title: String((result as { value?: string })?.value ?? "") };
        }
        case "text": {
          await ensureInjected(s);
          const t = await evalBb<string>(
            s,
            "textContent",
            JSON.stringify(resolveSelector(selector!)),
          );
          return { text: t };
        }
        case "html": {
          await ensureInjected(s);
          const h = await evalBb<string>(
            s,
            "innerHtml",
            JSON.stringify(resolveSelector(selector!)),
          );
          return { html: h };
        }
        case "value": {
          await ensureInjected(s);
          const v = await evalBb<string>(
            s,
            "inputValue",
            JSON.stringify(resolveSelector(selector!)),
          );
          return { value: v };
        }
        case "box": {
          await ensureInjected(s);
          const a = await evalBb<{
            ok: boolean;
            x: number;
            y: number;
            rect?: { width: number; height: number };
            error?: string;
          }>(s, "actionable", JSON.stringify(resolveSelector(selector!)));
          if (!a.ok) throw new Error("box: " + a.error);
          return { x: Math.round(a.x), y: Math.round(a.y) };
        }
        case "visible": {
          await ensureInjected(s);
          const v = await evalBb<boolean>(
            s,
            "isVisible",
            JSON.stringify(resolveSelector(selector!)),
          );
          return { visible: v };
        }
        case "checked": {
          await ensureInjected(s);
          const c = await evalBb<boolean>(
            s,
            "isChecked",
            JSON.stringify(resolveSelector(selector!)),
          );
          return { checked: c };
        }
        case "markdown": {
          await ensureInjected(s);
          const target = selector ? resolveSelector(selector) : "body";
          const html = await evalBb<string>(
            s,
            "innerHtml",
            JSON.stringify(target),
          );
          return { markdown: NodeHtmlMarkdown.translate(html) };
        }
        default:
          throw new Error(`Unknown get type: ${what}`);
      }
    }

    case "screenshot": {
      ensurePage();
      const s = pageCdp;
      const [opts] = args as [
        {
          path?: string;
          fullPage?: boolean;
          type?: string;
          quality?: number;
          clip?: { x: number; y: number; width: number; height: number };
        },
      ];
      const format = (opts?.type === "jpeg" ? "jpeg" : "png") as "png" | "jpeg";
      const params: Protocol.Page.CaptureScreenshotRequest = {
        format,
        ...(format === "jpeg" && typeof opts?.quality === "number"
          ? { quality: opts.quality }
          : {}),
        ...(opts?.fullPage ? { captureBeyondViewport: true } : {}),
        ...(opts?.clip
          ? {
              clip: {
                x: opts.clip.x,
                y: opts.clip.y,
                width: opts.clip.width,
                height: opts.clip.height,
                scale: 1,
              },
            }
          : {}),
      };
      const { data } = await s.send<Protocol.Page.CaptureScreenshotResponse>(
        "Page.captureScreenshot",
        params,
      );
      if (opts?.path) {
        await fs.writeFile(opts.path, Buffer.from(data, "base64"));
        return { saved: opts.path };
      }
      return { base64: data };
    }

    case "snapshot": {
      const pg = ensurePage();
      const [compact] = args as [boolean?];
      const snap = await pg.snapshot();
      const refMap: RefMap = {
        xpathMap: snap.xpathMap ?? {},
        urlMap: snap.urlMap ?? {},
      };
      setRefMap(refMap);
      if (compact) {
        return { tree: snap.formattedTree };
      }
      return {
        tree: snap.formattedTree,
        xpathMap: snap.xpathMap,
        urlMap: snap.urlMap,
      };
    }

    case "viewport": {
      ensurePage();
      const s = pageCdp;
      const [width, height, scale] = args as [number, number, number?];
      await s.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: scale ?? 1,
        mobile: false,
        screenWidth: width,
        screenHeight: height,
        positionX: 0,
        positionY: 0,
        scale: 1,
      } as Protocol.Emulation.SetDeviceMetricsOverrideRequest);
      return { viewport: { width, height } };
    }

    case "eval": {
      ensurePage();
      const s = pageCdp;
      const [expr] = args as [string];
      const { result, exceptionDetails } =
        await s.send<Protocol.Runtime.EvaluateResponse>("Runtime.evaluate", {
          expression: expr,
          returnByValue: true,
          awaitPromise: true,
        });
      if (exceptionDetails) {
        throw new Error(
          exceptionDetails.text ||
            exceptionDetails.exception?.description ||
            "Evaluation failed",
        );
      }
      return { result: (result as { value?: unknown })?.value };
    }

    case "is": {
      const s = pageCdp;
      const [check, selector] = args as [string, string];
      await ensureInjected(s);
      const resolved = resolveSelector(selector);
      if (check === "visible") {
        const v = await evalBb<boolean>(
          s,
          "isVisible",
          JSON.stringify(resolved),
        );
        return { visible: v };
      }
      if (check === "checked") {
        const c = await evalBb<boolean>(
          s,
          "isChecked",
          JSON.stringify(resolved),
        );
        return { checked: c };
      }
      throw new Error(`Unknown check: ${check}`);
    }

    case "wait": {
      ensurePage();
      const s = pageCdp;
      const [type, arg, o] = args as [
        string,
        string?,
        { timeout?: number; state?: string }?,
      ];
      const to = o?.timeout ?? 30000;
      switch (type) {
        case "load": {
          const st =
            (arg as "load" | "domcontentloaded" | "networkidle") ?? "load";
          const target: "DOMContentLoaded" | "load" | "networkAlmostIdle" =
            st === "domcontentloaded"
              ? "DOMContentLoaded"
              : st === "networkidle"
                ? "networkAlmostIdle"
                : "load";
          // Fast path: if already in target state, resolve immediately.
          const { result } = await s.send<Protocol.Runtime.EvaluateResponse>(
            "Runtime.evaluate",
            { expression: "document.readyState", returnByValue: true },
          );
          const rs = String((result as { value?: string })?.value ?? "");
          if (
            target === "DOMContentLoaded" &&
            (rs === "interactive" || rs === "complete")
          ) {
            break;
          }
          if (
            (target === "load" || target === "networkAlmostIdle") &&
            rs === "complete"
          ) {
            // For load: already loaded → resolve. For networkAlmostIdle: still wait below.
            if (target === "load") break;
          }
          await s.send("Page.enable", {}).catch(() => {});
          await s
            .send("Page.setLifecycleEventsEnabled", { enabled: true })
            .catch(() => {});
          await waitForLifecycle(s, target, to, {});
          break;
        }
        case "selector": {
          const wantState =
            (o?.state as "attached" | "detached" | "visible" | "hidden") ??
            "visible";
          await ensureInjected(s);
          const xp = JSON.stringify(resolveSelector(arg!));
          const expr = `(() => {
            try {
              const el = window.__bb && window.__bb.query(${xp});
              if (!el) return ${JSON.stringify(wantState === "detached")};
              if (${JSON.stringify(wantState === "attached")}) return true;
              if (${JSON.stringify(wantState === "detached")}) return false;
              const a = window.__bb.actionable(${xp});
              const v = a && a.ok && a.visible;
              return ${JSON.stringify(wantState === "visible")} ? !!v : !v;
            } catch (e) { return false; }
          })()`;
          const end = Date.now() + to;
          while (Date.now() < end) {
            const { result } = await s.send<Protocol.Runtime.EvaluateResponse>(
              "Runtime.evaluate",
              { expression: expr, returnByValue: true },
            );
            if ((result as { value?: boolean })?.value) {
              break;
            }
            await new Promise((r) => setTimeout(r, 50));
          }
          if (Date.now() >= end) {
            throw new Error(
              `wait selector timed out after ${to}ms for state=${wantState}`,
            );
          }
          break;
        }
        case "timeout": {
          await new Promise((r) => setTimeout(r, parseInt(String(arg), 10)));
          break;
        }
        default:
          throw new Error(`Unknown wait type: ${type}`);
      }
      return { waited: true };
    }

    case "cursor": {
      const s = pageCdp;
      await s
        .send("Page.addScriptToEvaluateOnNewDocument", {
          source: CURSOR_OVERLAY_SCRIPT,
        })
        .catch(() => {});
      await s
        .send("Runtime.evaluate", {
          expression: CURSOR_OVERLAY_SCRIPT,
          returnByValue: true,
        })
        .catch(() => {});
      return { cursor: "enabled" };
    }

    case "pages": {
      const pages = context.pages() as BrowsePage[];
      return {
        pages: pages.map((p2, i) => ({
          index: i,
          url: p2.url(),
          targetId: p2.targetId(),
        })),
      };
    }
    case "newpage": {
      const [url] = args as [string?];
      const newPage = (await context.newPage(url)) as BrowsePage;
      return {
        created: true,
        url: newPage.url(),
        targetId: newPage.targetId(),
      };
    }
    case "tab_switch": {
      const [index] = args as [number];
      const pages2 = context.pages() as BrowsePage[];
      if (index < 0 || index >= pages2.length) {
        throw new Error(
          `Tab index ${index} out of range (0-${pages2.length - 1})`,
        );
      }
      context.setActivePage(pages2[index]);
      return { switched: true, index, url: pages2[index]!.url() };
    }
    case "tab_close": {
      const [index] = args as [number?];
      const pages2 = context.pages() as BrowsePage[];
      const targetIndex = index ?? pages2.length - 1;
      if (targetIndex < 0 || targetIndex >= pages2.length) {
        throw new Error(
          `Tab index ${targetIndex} out of range (0-${pages2.length - 1})`,
        );
      }
      if (pages2.length === 1) {
        throw new Error("Cannot close the last tab");
      }
      await pages2[targetIndex]!.close();
      return { closed: true, index: targetIndex };
    }

    case "refs": {
      const refMap = getRefMap();
      return {
        count: Object.keys(refMap.xpathMap).length,
        xpathMap: refMap.xpathMap,
        urlMap: refMap.urlMap,
      };
    }

    case "network_enable":
    case "network_disable":
    case "network_path":
    case "network_clear": {
      return runNetworkCommand(command, pageCdp);
    }

    case "stop": {
      process.nextTick(() => {
        process.emit("SIGTERM" as const);
      });
      return { stopping: true };
    }

    default:
      throw new Error(`Unknown command: ${command}`);
  }
}
