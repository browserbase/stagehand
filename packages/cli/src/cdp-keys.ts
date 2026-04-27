import type { Protocol } from "devtools-protocol";
import type { CDPSession } from "./cdp-injected.js";

const NAMED: Record<
  string,
  { key: string; code: string; vk: number; text?: string; unmodifiedText?: string }
> = {
  Enter: {
    key: "Enter",
    code: "Enter",
    vk: 13,
    text: "\r",
    unmodifiedText: "\r",
  },
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  Delete: { key: "Delete", code: "Delete", vk: 46 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  Home: { key: "Home", code: "Home", vk: 36 },
  End: { key: "End", code: "End", vk: 35 },
  PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
  PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
  Alt: { key: "Alt", code: "AltLeft", vk: 18 },
  Control: { key: "Control", code: "ControlLeft", vk: 17 },
  Meta: { key: "Meta", code: "MetaLeft", vk: 91 },
  Shift: { key: "Shift", code: "ShiftLeft", vk: 16 },
  " ": { key: " ", code: "Space", vk: 32, text: " ", unmodifiedText: " " },
};

function isMacOS(): boolean {
  return process.platform === "darwin";
}

function macCommandsForCode(code: string, pressed: Set<string>): string[] {
  if (!isMacOS()) return [];
  const parts: string[] = [];
  if (pressed.has("Shift")) parts.push("Shift");
  if (pressed.has("Control")) parts.push("Control");
  if (pressed.has("Alt")) parts.push("Alt");
  if (pressed.has("Meta")) parts.push("Meta");
  parts.push(code);
  const shortcut = parts.join("+");
  const table: Record<string, string> = {
    "Meta+KeyA": "selectAll",
    "Meta+KeyC": "copy",
    "Meta+KeyX": "cut",
    "Meta+KeyV": "paste",
    "Meta+KeyZ": "undo",
  };
  const c = table[shortcut];
  return c ? [c] : [];
}

function normalizeModifierKey(key: string): string {
  const lower = key.toLowerCase();
  switch (lower) {
    case "cmd":
    case "command":
    case "controlormeta":
      return isMacOS() ? "Meta" : "Control";
    case "win":
    case "windows":
      return "Meta";
    case "ctrl":
    case "control":
      return "Control";
    case "option":
    case "alt":
      return "Alt";
    case "shift":
      return "Shift";
    case "meta":
      return "Meta";
    case "enter":
    case "return":
      return "Enter";
    case "esc":
    case "escape":
      return "Escape";
    case "backspace":
      return "Backspace";
    case "tab":
      return "Tab";
    case "space":
    case "spacebar":
      return " ";
    case "delete":
    case "del":
      return "Delete";
    case "left":
    case "arrowleft":
      return "ArrowLeft";
    case "right":
    case "arrowright":
      return "ArrowRight";
    case "up":
    case "arrowup":
      return "ArrowUp";
    case "down":
    case "arrowdown":
      return "ArrowDown";
    case "home":
      return "Home";
    case "end":
      return "End";
    case "pageup":
    case "pgup":
      return "PageUp";
    case "pagedown":
    case "pgdn":
      return "PageDown";
    default:
      return key;
  }
}

function describePrintableKey(
  ch: string,
  pressed: Set<string>,
): { key: string; code?: string; vk?: number } {
  const shiftDown = pressed.has("Shift");
  if (/^[a-zA-Z]$/.test(ch)) {
    const upper = ch.toUpperCase();
    return {
      key: shiftDown ? upper : upper.toLowerCase(),
      code: `Key${upper}`,
      vk: upper.charCodeAt(0),
    };
  }
  if (/^[0-9]$/.test(ch)) {
    return { key: ch, code: `Digit${ch}`, vk: ch.charCodeAt(0) };
  }
  if (ch === " ") {
    return { key: " ", code: "Space", vk: 32 };
  }
  return { key: shiftDown ? ch.toUpperCase() : ch, vk: ch.toUpperCase().charCodeAt(0) };
}

async function keyDown(
  s: CDPSession,
  key: string,
  pressed: Set<string>,
): Promise<void> {
  const normalizedKey = normalizeModifierKey(key);
  const modKeys = ["Alt", "Control", "Meta", "Shift"];
  if (modKeys.includes(normalizedKey)) pressed.add(normalizedKey);

  let modifiers = 0;
  if (pressed.has("Alt")) modifiers |= 1;
  if (pressed.has("Control")) modifiers |= 2;
  if (pressed.has("Meta")) modifiers |= 4;
  if (pressed.has("Shift")) modifiers |= 8;

  if (normalizedKey.length === 1) {
    const hasNonShift =
      pressed.has("Alt") || pressed.has("Control") || pressed.has("Meta");
    if (hasNonShift) {
      const desc = describePrintableKey(normalizedKey, pressed);
      const mac = macCommandsForCode(desc.code ?? "", pressed);
      const req: Protocol.Input.DispatchKeyEventRequest = {
        type: "rawKeyDown",
        modifiers,
        key: desc.key,
        ...(desc.code ? { code: desc.code } : {}),
        ...(typeof desc.vk === "number"
          ? { windowsVirtualKeyCode: desc.vk }
          : {}),
        ...(mac.length ? { commands: mac } : {}),
      } as Protocol.Input.DispatchKeyEventRequest;
      await s.send("Input.dispatchKeyEvent", req);
    } else {
      await s.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        text: normalizedKey,
        unmodifiedText: normalizedKey,
        modifiers,
      } as Protocol.Input.DispatchKeyEventRequest);
    }
    return;
  }

  const entry = NAMED[normalizedKey] ?? null;
  if (entry) {
    const mac = macCommandsForCode(entry.code, pressed);
    const includeText = !!entry.text && modifiers === 0;
    await s.send("Input.dispatchKeyEvent", {
      type: includeText ? "keyDown" : "rawKeyDown",
      key: entry.key,
      code: entry.code,
      windowsVirtualKeyCode: entry.vk,
      modifiers,
      ...(includeText
        ? {
            text: entry.text,
            unmodifiedText: entry.unmodifiedText ?? entry.text,
          }
        : {}),
      ...(mac.length ? { commands: mac } : {}),
    } as Protocol.Input.DispatchKeyEventRequest);
    return;
  }

  await s.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: normalizedKey,
    modifiers,
  } as Protocol.Input.DispatchKeyEventRequest);
}

function modMask(pressed: Set<string>): number {
  let m = 0;
  if (pressed.has("Alt")) m |= 1;
  if (pressed.has("Control")) m |= 2;
  if (pressed.has("Meta")) m |= 4;
  if (pressed.has("Shift")) m |= 8;
  return m;
}

async function keyUp(
  s: CDPSession,
  key: string,
  pressed: Set<string>,
): Promise<void> {
  const normalizedKey = normalizeModifierKey(key);
  const modKeys = ["Alt", "Control", "Meta", "Shift"];
  if (modKeys.includes(normalizedKey)) pressed.delete(normalizedKey);
  const modifiers = modMask(pressed);

  if (normalizedKey.length === 1) {
    const desc = describePrintableKey(normalizedKey, pressed);
    await s.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: desc.key,
      code: desc.code,
      windowsVirtualKeyCode: desc.vk,
      modifiers,
    } as Protocol.Input.DispatchKeyEventRequest);
    return;
  }

  const entry = NAMED[normalizedKey] ?? null;
  if (entry) {
    await s.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: entry.key,
      code: entry.code,
      windowsVirtualKeyCode: entry.vk,
      modifiers,
    } as Protocol.Input.DispatchKeyEventRequest);
    return;
  }

  await s.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: normalizedKey,
    modifiers,
  } as Protocol.Input.DispatchKeyEventRequest);
}

function splitKeyCombo(keyString: string): string[] {
  if (keyString === "+") return ["+"];
  const keys: string[] = [];
  let building = "";
  for (const ch of keyString) {
    if (ch === "+" && building) {
      keys.push(building);
      building = "";
    } else {
      building += ch;
    }
  }
  if (building) keys.push(building);
  return keys;
}

/**
 * keyPress compatible with @browserbasehq/stagehand Page.keyPress
 */
export async function dispatchKeyPress(
  s: CDPSession,
  key: string,
  options?: { delay?: number },
): Promise<void> {
  const delay = Math.max(0, options?.delay ?? 0);
  const sleep = (ms: number) =>
    new Promise<void>((r) => (ms > 0 ? setTimeout(r, ms) : r()));
  const tokens = splitKeyCombo(key);
  const mainKey = tokens[tokens.length - 1];
  const modifierKeys = tokens.slice(0, -1);
  const pressed = new Set<string>();

  try {
    for (const mod of modifierKeys) {
      await keyDown(s, mod, pressed);
    }
    await keyDown(s, mainKey, pressed);
    if (delay) await sleep(delay);
    await keyUp(s, mainKey, pressed);
    for (let i = modifierKeys.length - 1; i >= 0; i--) {
      await keyUp(s, modifierKeys[i], pressed);
    }
  } catch (e) {
    pressed.clear();
    throw e;
  }
}

/** Per-character typing with optional mistakes (ported from Page.type) */
export async function dispatchTypeText(
  s: CDPSession,
  text: string,
  options?: { delay?: number; withMistakes?: boolean },
): Promise<void> {
  const delay = Math.max(0, options?.delay ?? 0);
  const withMistakes = !!options?.withMistakes;
  const sleep = (ms: number) =>
    new Promise<void>((r) => (ms > 0 ? setTimeout(r, ms) : r()));

  const keyStroke = async (
    ch: string,
    override?: { key: string; code: string; windowsVirtualKeyCode: number },
  ) => {
    if (override) {
      const base: Protocol.Input.DispatchKeyEventRequest = {
        type: "keyDown",
        key: override.key,
        code: override.code,
        windowsVirtualKeyCode: override.windowsVirtualKeyCode,
      } as Protocol.Input.DispatchKeyEventRequest;
      await s.send("Input.dispatchKeyEvent", base);
      await s.send("Input.dispatchKeyEvent", {
        ...base,
        type: "keyUp",
      } as Protocol.Input.DispatchKeyEventRequest);
      return;
    }
    const isLetter = /^[a-zA-Z]$/.test(ch);
    const isDigit = /^[0-9]$/.test(ch);
    let k = ch;
    let code = "";
    let vk: number | undefined;
    if (isLetter) {
      k = ch;
      code = `Key${ch.toUpperCase()}`;
      vk = ch.toUpperCase().charCodeAt(0);
    } else if (isDigit) {
      k = ch;
      code = `Digit${ch}`;
      vk = ch.charCodeAt(0);
    } else if (ch === " ") {
      k = " ";
      code = "Space";
      vk = 32;
    }
    const down: Protocol.Input.DispatchKeyEventRequest = {
      type: "keyDown",
      key: k,
      code: code || undefined,
      text: ch,
      unmodifiedText: ch,
      windowsVirtualKeyCode: vk,
    };
    await s.send("Input.dispatchKeyEvent", down);
    await s.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: k,
      code: code || undefined,
      windowsVirtualKeyCode: vk,
    } as Protocol.Input.DispatchKeyEventRequest);
  };

  const pressBackspace = async () =>
    keyStroke("\b", { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });

  const randomPrintable = (avoid: string): string => {
    const pool =
      "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,;:'\"!?@#$%^&*()-_=+[]{}<>/\\|`~";
    let c = avoid;
    while (c === avoid) {
      c = pool[Math.floor(Math.random() * pool.length)]!;
    }
    return c;
  };

  for (const ch of text) {
    if (ch === "\n" || ch === "\r") {
      await keyStroke(ch, { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    } else if (ch === "\t") {
      await keyStroke(ch, { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    } else {
      if (withMistakes && Math.random() < 0.12) {
        const wrong = randomPrintable(ch);
        await keyStroke(wrong);
        if (delay) await sleep(delay);
        await pressBackspace();
        if (delay) await sleep(delay);
      }
      await keyStroke(ch);
    }
    if (delay) await sleep(delay);
  }
}
