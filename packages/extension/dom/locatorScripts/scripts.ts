export interface ClickEventOptions {
  bubbles?: boolean;
  cancelable?: boolean;
  composed?: boolean;
  detail?: number;
}

export function ensureFileInputElement(this: Element): boolean {
  try {
    const tag = (this as HTMLElement).tagName?.toLowerCase() ?? "";
    if (tag !== "input") return false;
    const type = String((this as HTMLInputElement).type ?? "").toLowerCase();
    return type === "file";
  } catch {
    return false;
  }
}

export interface SerializedFilePayload {
  name: string;
  mimeType: string;
  base64: string;
  lastModified?: number;
}

export function assignFilePayloadsToInputElement(
  this: Element,
  payloads: SerializedFilePayload[],
): boolean {
  try {
    const input = this as HTMLInputElement;
    if (!input || input.tagName?.toLowerCase() !== "input") return false;
    if ((input.type ?? "").toLowerCase() !== "file") return false;

    const transfer: DataTransfer | null = (() => {
      try {
        return new DataTransfer();
      } catch {
        return null;
      }
    })();
    if (!transfer) return false;

    const entries = Array.isArray(payloads) ? payloads : [];
    for (const payload of entries) {
      if (!payload) continue;
      const name = payload.name || "upload.bin";
      const mimeType = payload.mimeType || "application/octet-stream";
      const lastModified =
        typeof payload.lastModified === "number" ? payload.lastModified : Date.now();

      const binary = window.atob(payload.base64 ?? "");
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: mimeType });
      const file = new File([blob], name, { type: mimeType, lastModified });
      transfer.items.add(file);
    }

    input.files = transfer.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  } catch {
    return false;
  }
}

export function dispatchDomClick(this: Element, options?: ClickEventOptions): void {
  const opts = options ?? {};
  try {
    const event = new MouseEvent("click", {
      bubbles: !!opts.bubbles,
      cancelable: !!opts.cancelable,
      composed: !!opts.composed,
      detail: typeof opts.detail === "number" ? opts.detail : 1,
      view: this?.ownerDocument?.defaultView ?? window,
    });
    this.dispatchEvent(event);
  } catch {
    try {
      (this as HTMLElement).click();
    } catch {}
  }
}

/**
 * `fx` / `fy` are fractions (0–1) of the element's `getBoundingClientRect()`
 * at the scroll position {@link findClickablePoint} left the page in.
 */
export type ClickablePointResult =
  | { status: "ok"; fx: number; fy: number }
  | { status: "covered"; coveredBy: string | null };

/**
 * Find a point on the element that a pointer click would actually reach,
 * scrolling the element if something (a fixed header, a banner) covers it.
 *
 * Points come from the element's fragments (`getClientRects()`), not its
 * bounding rect: a wrapped inline element has one fragment per line, and the
 * center of its bounding rect can fall outside all of them.
 *
 * Centers are tried before off-center points because for sliders, canvases
 * and maps the position matters. A hit on one of the element's `<label>`s
 * counts, since custom checkboxes often hide the native input under its label.
 *
 * Returns null if the element can't be measured. Must stay self-contained: it
 * is sent to the page as `toString()`.
 */
export function findClickablePoint(this: Element): ClickablePointResult | null {
  try {
    const el = this as Element;
    if (!el.isConnected) return null;

    const root = el.getRootNode() as Document | ShadowRoot;
    if (typeof root.elementFromPoint !== "function") return null;

    const labels: Element[] = Array.from((el as HTMLInputElement).labels ?? []);

    const reaches = (hit: Element | null): boolean => {
      if (!hit) return false;
      for (let n: Node | null = hit; n;) {
        if (n === el) return true;
        n = n.parentNode ?? (n as ShadowRoot).host ?? null;
      }
      return labels.some((label) => label === hit || label.contains(hit));
    };

    type Layout = { bounds: DOMRect; fragments: DOMRect[] };
    const measure = (): Layout | null => {
      const bounds = el.getBoundingClientRect();
      if (!(bounds.width > 0 && bounds.height > 0)) return null;
      const fragments = Array.from(el.getClientRects()).filter(
        (rect) => rect.width > 0 && rect.height > 0,
      );
      return { bounds, fragments: fragments.length > 0 ? fragments : [bounds] };
    };

    type Point = readonly [number, number];
    const pointIn = (rect: DOMRect, fx: number, fy: number): Point => [
      rect.left + rect.width * fx,
      rect.top + rect.height * fy,
    ];
    const primaryPoint = (layout: Layout): Point => pointIn(layout.fragments[0], 0.5, 0.5);

    const tryPoint = (layout: Layout, [x, y]: Point): ClickablePointResult | null =>
      reaches(root.elementFromPoint(x, y))
        ? {
            status: "ok",
            fx: (x - layout.bounds.left) / layout.bounds.width,
            fy: (y - layout.bounds.top) / layout.bounds.height,
          }
        : null;

    type Block = "center" | "end" | "start";
    // Instant, so a smooth-scrolling page is measured after the scroll finishes.
    const scrollTo = (block: Block) =>
      el.scrollIntoView({ block, inline: block, behavior: "instant" });

    const scrolls: Array<Block | null> = [null, "center", "end", "start"];
    for (const block of scrolls) {
      if (block) scrollTo(block);
      const layout = measure();
      if (!layout) return null;
      const found = tryPoint(layout, primaryPoint(layout));
      if (found) return found;
    }

    // The original scroll position is gone by now, so retry the alternatives only.
    const offCenter: Array<readonly [number, number]> = [
      [0.5, 0.25],
      [0.5, 0.75],
      [0.25, 0.5],
      [0.75, 0.5],
      [0.25, 0.25],
      [0.75, 0.25],
      [0.25, 0.75],
      [0.75, 0.75],
    ];
    for (const block of ["center", "end", "start"] as const) {
      scrollTo(block);
      const layout = measure();
      if (!layout) return null;
      const points = [
        ...layout.fragments.slice(1).map((fragment) => pointIn(fragment, 0.5, 0.5)),
        ...layout.fragments.flatMap((fragment) =>
          offCenter.map(([fx, fy]) => pointIn(fragment, fx, fy)),
        ),
      ];
      for (const point of points) {
        const found = tryPoint(layout, point);
        if (found) return found;
      }
    }

    // Centered is the likeliest spot for the caller's fallback click to work.
    scrollTo("center");
    const layout = measure();
    const top = layout ? root.elementFromPoint(...primaryPoint(layout)) : null;
    let coveredBy: string | null = null;
    if (top) {
      const tag = top.tagName.toLowerCase();
      const cls = typeof top.className === "string" ? top.className.trim().split(/\s+/)[0] : "";
      coveredBy = top.id ? `${tag}#${top.id}` : cls ? `${tag}.${cls}` : tag;
    }
    return { status: "covered", coveredBy };
  } catch {
    return null;
  }
}

export function scrollElementToPercent(this: Element, percent: number | string): boolean {
  const normalize = (value: unknown): number => {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    const str = String(value ?? "").trim();
    if (!str) return 0;
    const numeric = parseFloat(str.replace("%", ""));
    if (Number.isNaN(numeric) || !Number.isFinite(numeric)) return 0;
    return numeric;
  };

  try {
    const pct = Math.max(0, Math.min(normalize(percent), 100));
    const element = this as HTMLElement;
    const tag = element.tagName?.toLowerCase() ?? "";

    const scrollWindow = tag === "html" || tag === "body";
    if (scrollWindow) {
      const root =
        element.ownerDocument?.scrollingElement ||
        element.ownerDocument?.documentElement ||
        element.ownerDocument?.body ||
        document.scrollingElement ||
        document.documentElement ||
        document.body;
      const scrollHeight = root?.scrollHeight ?? document.body.scrollHeight ?? 0;
      const viewportHeight = element.ownerDocument?.defaultView?.innerHeight ?? window.innerHeight;
      const maxTop = Math.max(0, scrollHeight - viewportHeight);
      const top = maxTop * (pct / 100);
      element.ownerDocument?.defaultView?.scrollTo({
        top,
        left: element.ownerDocument?.defaultView?.scrollX ?? window.scrollX ?? 0,
        behavior: "smooth",
      });
      return true;
    }

    const scrollHeight = element.scrollHeight ?? 0;
    const clientHeight = element.clientHeight ?? 0;
    const maxTop = Math.max(0, scrollHeight - clientHeight);
    const top = maxTop * (pct / 100);
    element.scrollTo({
      top,
      left: element.scrollLeft ?? 0,
      behavior: "smooth",
    });
    return true;
  } catch {
    return false;
  }
}

export type FillElementResult =
  | { status: "done" }
  | { status: "needsinput"; value: string; reason?: string }
  | { status: "error"; reason: string };

export function prepareElementForTyping(this: Element): boolean {
  try {
    const element = this as HTMLElement;
    if (!element.isConnected) return false;

    const doc = element.ownerDocument || document;
    const win = doc.defaultView || window;

    let received = false;
    const onFocus = () => {
      received = true;
    };
    element.addEventListener("focus", onFocus, { capture: true });
    try {
      element.focus?.();
    } catch {
    } finally {
      element.removeEventListener("focus", onFocus, { capture: true });
    }
    // Same rule as focusElement(), repeated because each script must be self-contained.
    const hasFocus = (): boolean => {
      if (received) return true;
      const active = (element.getRootNode() as Document | ShadowRoot).activeElement;
      if (!active) return false;
      return element.contains(active) || (element.isContentEditable && active.contains(element));
    };

    if (!element.isContentEditable && !hasFocus()) return false;

    if (element instanceof win.HTMLInputElement || element instanceof win.HTMLTextAreaElement) {
      try {
        if (typeof element.select === "function") {
          element.select();
          return true;
        }
      } catch {}

      try {
        const length = (element.value ?? "").length;
        if (typeof element.setSelectionRange === "function") {
          element.setSelectionRange(0, length);
          return true;
        }
      } catch {}

      return true;
    }

    if (element.isContentEditable) {
      const selection = doc.getSelection?.();
      const range = doc.createRange?.();
      if (selection && range) {
        try {
          range.selectNodeContents(element);
          selection.removeAllRanges();
          selection.addRange(range);
        } catch {}
      }
      // Selecting inside an editor focuses its editing host, so check only now.
      return hasFocus();
    }

    return false;
  } catch {
    return false;
  }
}

export function fillElementValue(this: Element, rawValue: string): FillElementResult {
  const inputTypesToSetValue = new Set([
    "color",
    "date",
    "datetime-local",
    "month",
    "range",
    "time",
    "week",
  ]);
  const inputTypesToTypeInto = new Set([
    "",
    "email",
    "number",
    "password",
    "search",
    "tel",
    "text",
    "url",
  ]);
  const element = this as HTMLElement;
  if (!element.isConnected) {
    return { status: "error", reason: "notconnected" };
  }

  const doc = element.ownerDocument || document;
  const win = doc.defaultView || window;
  let fallbackValue = rawValue ?? "";

  try {
    const dispatchInputAndChange = (eventValue: string): void => {
      let inputEvent: Event;
      if (typeof win.InputEvent === "function") {
        try {
          inputEvent = new win.InputEvent("input", {
            bubbles: true,
            composed: true,
            data: eventValue,
            inputType: "insertText",
          });
        } catch {
          inputEvent = new win.Event("input", {
            bubbles: true,
            composed: true,
          });
        }
      } else {
        inputEvent = new win.Event("input", { bubbles: true, composed: true });
      }

      element.dispatchEvent(inputEvent);

      const changeEvent = new win.Event("change", { bubbles: true });
      element.dispatchEvent(changeEvent);
    };

    if (element instanceof win.HTMLInputElement) {
      const type = (element.type || "").toLowerCase();

      if (!inputTypesToTypeInto.has(type) && !inputTypesToSetValue.has(type)) {
        return { status: "error", reason: `unsupported-input-type:${type}` };
      }

      let valueForTyping = rawValue;

      if (type === "number") {
        const trimmed = rawValue.trim();
        if (trimmed !== "" && Number.isNaN(Number(trimmed))) {
          return { status: "error", reason: "invalid-number-value" };
        }
        valueForTyping = trimmed;
      }

      fallbackValue = valueForTyping;

      if (inputTypesToSetValue.has(type)) {
        const trimmed = rawValue.trim();
        fallbackValue = trimmed;
        try {
          element.focus();
        } catch {}

        const prototype = win.HTMLInputElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
        const nativeSetter = descriptor?.set;

        if (typeof nativeSetter === "function") {
          nativeSetter.call(element, trimmed);
        } else {
          element.value = trimmed;
        }

        const tracker = (
          element as unknown as {
            _valueTracker?: { setValue?: (next: string) => void };
          }
        )._valueTracker;
        tracker?.setValue?.(trimmed);

        if (element.value !== trimmed) {
          return { status: "error", reason: "malformed-value" };
        }

        dispatchInputAndChange(trimmed);
        return { status: "done" };
      }

      return { status: "needsinput", value: valueForTyping };
    }

    if (element instanceof win.HTMLTextAreaElement) {
      fallbackValue = rawValue;
      return { status: "needsinput", value: rawValue };
    }

    if (element instanceof win.HTMLSelectElement) {
      return { status: "error", reason: "unsupported-element" };
    }

    if (element.isContentEditable) {
      fallbackValue = rawValue;
      return { status: "needsinput", value: rawValue };
    }

    return { status: "error", reason: "unsupported-element" };
  } catch (error) {
    let reason = "exception";
    if (error && typeof error === "object") {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string" && message.trim().length > 0) {
        reason = `exception:${message}`;
      }
    }
    return { status: "needsinput", value: fallbackValue, reason };
  }
}

/**
 * Focus the element and report whether keyboard input will reach it.
 *
 * A widget may hand focus to another field when it receives it, so a `focus`
 * event on the element counts even if the active element is elsewhere. Must
 * stay self-contained: it is sent to the page as `toString()`.
 */
export function focusElement(this: Element): boolean {
  const element = this as HTMLElement;
  let received = false;
  const onFocus = () => {
    received = true;
  };
  element.addEventListener("focus", onFocus, { capture: true });
  try {
    element.focus?.();
  } catch {
  } finally {
    element.removeEventListener("focus", onFocus, { capture: true });
  }
  if (received) return true;

  const active = (element.getRootNode() as Document | ShadowRoot).activeElement;
  if (!active) return false;
  return element.contains(active) || (element.isContentEditable && active.contains(element));
}

export function selectElementOptions(this: Element, rawValues: string | string[]): string[] {
  try {
    if (!(this instanceof HTMLSelectElement)) return [];

    const desired = Array.isArray(rawValues) ? rawValues : [rawValues];
    const wanted = new Set(desired.map((v) => String(v ?? "").trim()));

    const matches = (option: HTMLOptionElement): boolean => {
      const label = (option.label || option.textContent || "").trim();
      const value = String(option.value ?? "").trim();
      return wanted.has(label) || wanted.has(value);
    };

    if (this.multiple) {
      for (const option of Array.from(this.options)) {
        option.selected = matches(option);
      }
    } else {
      let chosen = false;
      for (const option of Array.from(this.options)) {
        if (!chosen && matches(option)) {
          option.selected = true;
          this.value = option.value;
          chosen = true;
        } else {
          option.selected = false;
        }
      }
    }

    const inputEvent = new Event("input", { bubbles: true });
    const changeEvent = new Event("change", { bubbles: true });
    this.dispatchEvent(inputEvent);
    this.dispatchEvent(changeEvent);

    return Array.from(this.selectedOptions).map((opt) => opt.value);
  } catch {
    return [];
  }
}

export function isElementVisible(this: Element): boolean {
  try {
    const element = this as HTMLElement;
    if (!element.isConnected) return false;

    const style =
      element.ownerDocument?.defaultView?.getComputedStyle(element) ??
      window.getComputedStyle(element);
    if (!style) return false;
    if (style.display === "none" || style.visibility === "hidden") return false;
    const opacity = parseFloat(style.opacity ?? "1");
    if (!Number.isFinite(opacity) || opacity === 0) return false;

    const rect = element.getBoundingClientRect();
    if (!rect) return false;
    if (Math.max(rect.width, rect.height) === 0) return false;

    if (element.getClientRects().length === 0) return false;
    return true;
  } catch {
    return false;
  }
}

export function isElementChecked(this: Element): boolean {
  try {
    const element = this as HTMLElement;
    const tag = (element.tagName || "").toLowerCase();
    if (tag === "input") {
      const type = (element as HTMLInputElement).type?.toLowerCase() ?? "";
      if (type === "checkbox" || type === "radio") {
        return !!(element as HTMLInputElement).checked;
      }
    }
    const aria = element.getAttribute?.("aria-checked");
    if (aria != null) return aria === "true";
    return false;
  } catch {
    return false;
  }
}

export function readElementInputValue(this: Element): string {
  try {
    const element = this as HTMLElement;
    const tag = (element.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea") {
      return String((element as HTMLInputElement | HTMLTextAreaElement).value ?? "");
    }
    if (tag === "select") {
      return String((element as unknown as HTMLSelectElement).value ?? "");
    }
    if (element.isContentEditable) {
      return String(element.textContent ?? "");
    }
    return "";
  } catch {
    return "";
  }
}

export function readElementTextContent(this: Element): string {
  try {
    return String(this.textContent ?? "");
  } catch {
    return "";
  }
}

export function readElementInnerHTML(this: Element): string {
  try {
    return String((this as HTMLElement).innerHTML ?? "");
  } catch {
    return "";
  }
}

export function readElementInnerText(this: Element): string {
  try {
    const element = this as HTMLElement;
    const inner = (element as HTMLElement & { innerText?: unknown }).innerText;
    if (typeof inner === "string" && inner.length > 0) {
      return inner;
    }
    const fallback = element.textContent;
    return typeof fallback === "string" ? fallback : "";
  } catch {
    return "";
  }
}
