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

export function scrollElementToPercent(this: Element, percent: number | string): Promise<boolean> {
  const normalize = (value: unknown): number => {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    const str = String(value ?? "").trim();
    if (!str) return 0;
    const numeric = parseFloat(str.replace("%", ""));
    if (Number.isNaN(numeric) || !Number.isFinite(numeric)) return 0;
    return numeric;
  };

  // A smooth scroll is still animating when scrollTo() returns. Resolve once the position
  // reaches the target or stops moving, capped so a page that never paints cannot hang.
  const waitForScrollToSettle = (readTop: () => number, targetTop: number): Promise<boolean> =>
    new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve(true);
      };
      const reached = () => Math.abs(readTop() - targetTop) <= 1;
      if (reached()) {
        finish();
        return;
      }
      let last = readTop();
      let stillFrames = 0;
      const check = () => {
        if (settled) return;
        const current = readTop();
        if (current === last) {
          if (reached()) return finish();
          stillFrames += 1;
          if (stillFrames >= 5) return finish();
        } else {
          stillFrames = 0;
        }
        last = current;
        requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
      setTimeout(finish, 3000);
    });

  try {
    const pct = Math.max(0, Math.min(normalize(percent), 100));
    const element = this as HTMLElement;
    const tag = element.tagName?.toLowerCase() ?? "";
    // Smooth scrolling only animates in a visible tab, so a background tab scrolls instantly.
    const behavior: ScrollBehavior =
      (element.ownerDocument ?? document).visibilityState === "hidden" ? "instant" : "smooth";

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
      const view = element.ownerDocument?.defaultView ?? window;
      view.scrollTo({
        top,
        left: view.scrollX ?? 0,
        behavior,
      });
      return waitForScrollToSettle(() => view.scrollY, top);
    }

    const scrollHeight = element.scrollHeight ?? 0;
    const clientHeight = element.clientHeight ?? 0;
    const maxTop = Math.max(0, scrollHeight - clientHeight);
    const top = maxTop * (pct / 100);
    element.scrollTo({
      top,
      left: element.scrollLeft ?? 0,
      behavior,
    });
    return waitForScrollToSettle(() => element.scrollTop, top);
  } catch {
    return Promise.resolve(false);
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

    try {
      if (typeof element.focus === "function") {
        element.focus();
      }
    } catch {}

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
      return true;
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

export function focusElement(this: Element): void {
  try {
    if (typeof (this as HTMLElement).focus === "function") {
      (this as HTMLElement).focus();
    }
  } catch {}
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
