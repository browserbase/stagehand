import type { Protocol } from "devtools-protocol";

/**
 * Injected into every page: shadow-piercing query, element actions, and XPath for pointer hits.
 * Registered via Page.addScriptToEvaluateOnNewDocument + immediate Runtime.evaluate.
 */
export const INJECTED_BOOTSTRAP = `(function installBrowseInjected() {
  if (window.__bb) return;
  function isXPath(s) {
    s = String(s).trim();
    return s.startsWith("/") || s.startsWith("(") || s.startsWith("//");
  }
  function walkShadow(root, visit) {
    if (!root) return;
    if (root.nodeType === 1) {
      try { if (visit(root) === true) return true; } catch (e) {}
      if (root.shadowRoot) {
        for (const n of root.shadowRoot.querySelectorAll("*")) {
          if (walkShadow(n, visit)) return true;
        }
      }
      for (const c of root.children) {
        if (walkShadow(c, visit)) return true;
      }
    }
  }
  function queryDeepCss(sel, root) {
    try {
      if (root.querySelector && root.querySelector(sel)) return root.querySelector(sel);
    } catch (e) {}
    var found = null;
    walkShadow(root, function (el) {
      try { if (el.matches(sel)) { found = el; return true; } } catch (e) {}
    });
    return found;
  }
  function queryOne(sel) {
    if (isXPath(sel)) {
      var r = document.evaluate(sel, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
      var n = r.singleNodeValue;
      if (!n) return null;
      // Document or DocumentFragment -> documentElement
      if (n.nodeType === 9 || n.nodeType === 11) return document.documentElement;
      // Text/attr/etc -> nearest Element ancestor
      if (n.nodeType !== 1) {
        var p = n.parentElement || (n.ownerElement || null);
        return p || document.documentElement;
      }
      return n;
    }
    return queryDeepCss(sel, document.documentElement) || null;
  }
  function centerPoint(el) {
    var r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, rect: r };
  }
  function actionable(sel) {
    var el = queryOne(sel);
    if (!el || el.nodeType !== 1) return { ok: false, error: "not found" };
    try { el.scrollIntoView({ block: "center", inline: "center" }); } catch (e) {}
    var st = getComputedStyle(el);
    var r = el.getBoundingClientRect();
    var visible = r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none" && parseFloat(st.opacity || "1") > 0;
    var dis = el.disabled || el.getAttribute("aria-disabled") === "true";
    var p = centerPoint(el);
    return { ok: true, x: p.x, y: p.y, visible: visible, enabled: !dis, rect: p.rect };
  }
  function setNativeValue(el, value) {
    var proto = Object.getPrototypeOf(el);
    var desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }
  function fill(sel, value) {
    var el = queryOne(sel);
    if (!el || el.nodeType !== 1) throw new Error("fill: element not found");
    el.focus();
    setNativeValue(el, "");
    setNativeValue(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }
  function selectOption(sel, values) {
    var el = queryOne(sel);
    if (!el || el.nodeType !== 1) throw new Error("select: element not found");
    if (el.tagName !== "SELECT") throw new Error("select: not a SELECT");
    el.focus();
    for (var i = 0; i < el.options.length; i++) el.options[i].selected = false;
    var out = [];
    for (var j = 0; j < values.length; j++) {
      var v = values[j];
      var opt = null;
      for (var k = 0; k < el.options.length; k++) {
        if (el.options[k].value === v) { opt = el.options[k]; break; }
      }
      if (opt) { opt.selected = true; out.push(opt.value); }
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return out;
  }
  function innerHtml(sel) {
    var el = queryOne(sel);
    if (!el) return "";
    return el.innerHTML || "";
  }
  function textContent(sel) {
    var el = queryOne(sel);
    if (!el) return "";
    return el.textContent || "";
  }
  function inputValue(sel) {
    var el = queryOne(sel);
    if (!el) return "";
    return "value" in el ? el.value : "";
  }
  function isVisible(sel) {
    var a = actionable(sel);
    if (!a.ok) return false;
    return a.visible;
  }
  function isChecked(sel) {
    var el = queryOne(sel);
    if (!el) return false;
    if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) return el.checked;
    return false;
  }
  function dispatchClick(sel, detail) {
    var el = queryOne(sel);
    if (!el) throw new Error("click: element not found");
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: detail || 1, view: window }));
    return true;
  }
  function xpathFromElement(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) {
      var d = String.fromCharCode(34);
      return "//" + "*[@id=" + d + el.id + d + "]";
    }
    var segs = [];
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      var name = n.nodeName.toLowerCase();
      var idx = 1;
      for (var s = n.previousElementSibling; s; s = s.previousElementSibling) {
        if (s.nodeName === n.nodeName) idx++;
      }
      segs.unshift(name + (idx > 1 ? "[" + idx + "]" : ""));
    }
    return segs.length ? "/" + segs.join("/") : "";
  }
  function xpathAtPoint(x, y) {
    var el = document.elementFromPoint(x, y);
    return xpathFromElement(el);
  }
  window.__bb = {
    query: queryOne,
    actionable: actionable,
    fill: fill,
    select: selectOption,
    innerHtml: innerHtml,
    textContent: textContent,
    inputValue: inputValue,
    isVisible: isVisible,
    isChecked: isChecked,
    dispatchClick: dispatchClick,
    xpathAtPoint: xpathAtPoint
  };
})();`;

const newDocumentScriptRegistered = new WeakSet<object>();
const frameNavReinjectListeners = new WeakSet<object>();

export type CDPSession = {
  send: <R = unknown>(method: string, params?: object) => Promise<R>;
  on: (event: string, handler: (params: unknown) => void) => void;
  off: (event: string, handler: (params: unknown) => void) => void;
};

/**
 * Page.enable + Runtime.enable + addScript (once) + run bootstrap on *current* document
 * (so __bb exists after navigations when JS world resets).
 */
export async function ensureInjected(session: CDPSession): Promise<void> {
  await session.send("Page.enable", {}).catch(() => {});
  await session.send("Runtime.enable", {}).catch(() => {});
  if (!newDocumentScriptRegistered.has(session as object)) {
    await session.send<Protocol.Page.AddScriptToEvaluateOnNewDocumentResponse>(
      "Page.addScriptToEvaluateOnNewDocument",
      { source: INJECTED_BOOTSTRAP },
    );
    newDocumentScriptRegistered.add(session as object);
  }
  if (!frameNavReinjectListeners.has(session as object)) {
    frameNavReinjectListeners.add(session as object);
    const reinject = () => {
      void session
        .send<Protocol.Runtime.EvaluateResponse>("Runtime.evaluate", {
          expression: INJECTED_BOOTSTRAP,
          returnByValue: true,
        })
        .catch(() => {});
    };
    session.on("Page.frameNavigated", reinject);
  }
  await session.send<Protocol.Runtime.EvaluateResponse>("Runtime.evaluate", {
    expression: INJECTED_BOOTSTRAP,
    returnByValue: true,
  });
}

/**
 * Get Runtime remote object id for the element found by __bb.query(selector).
 */
export async function getElementObjectId(
  session: CDPSession,
  resolvedSelector: string,
): Promise<Protocol.Runtime.RemoteObjectId> {
  const expr = `(() => { try { return window.__bb && window.__bb.query(${JSON.stringify(
    resolvedSelector,
  )}); } catch (e) { return null; } })()`;
  const { result } = await session.send<Protocol.Runtime.EvaluateResponse>(
    "Runtime.evaluate",
    {
      expression: expr,
      returnByValue: false,
    },
  );
  if (!result || !result.objectId) {
    throw new Error("Element not found for selector");
  }
  return result.objectId;
}

export async function releaseObject(
  session: CDPSession,
  objectId: Protocol.Runtime.RemoteObjectId,
): Promise<void> {
  await session
    .send("Runtime.releaseObject", { objectId })
    .catch(() => {});
}

/** @param argList Source inside `window.__bb[call](<here>)` — already-quoted literals */
export async function evalBb<T>(
  session: CDPSession,
  call: string,
  argList: string,
): Promise<T> {
  const expression = `(() => { 
    if (!window.__bb) return { __err: "no __bb" };
    try { return window.__bb['${call}'](${argList}); } 
    catch (e) { return { __err: String(e && e.message || e) }; }
  })()`;
  const { result } = await session.send<Protocol.Runtime.EvaluateResponse>(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
  );
  const v = result.value as T & { __err?: string };
  if (v && typeof v === "object" && (v as { __err?: string }).__err) {
    throw new Error((v as { __err: string }).__err);
  }
  return v;
}
