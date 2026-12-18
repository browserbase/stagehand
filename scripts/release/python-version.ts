type QuoteStyle = "basic" | "literal" | "multiline-basic" | "multiline-literal";

type VersionLocation = {
  value: string;
  start: number;
  end: number;
  quoteStart: number;
  quoteEnd: number;
  quoteStyle: QuoteStyle;
};

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isHorizontalWhitespace(char: string | undefined): boolean {
  return char === " " || char === "\t";
}

function isLineBreak(char: string | undefined): boolean {
  return char === "\n" || char === "\r";
}

function isBareKeyChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_-]/.test(char);
}

function skipHorizontalWhitespace(contents: string, index: number): number {
  let cursor = index;
  while (cursor < contents.length && isHorizontalWhitespace(contents[cursor])) {
    cursor++;
  }
  return cursor;
}

function skipToLineEnd(contents: string, index: number): number {
  let cursor = index;
  while (cursor < contents.length && !isLineBreak(contents[cursor])) {
    cursor++;
  }
  return cursor;
}

function skipLineBreak(contents: string, index: number): number {
  if (contents[index] === "\r" && contents[index + 1] === "\n") {
    return index + 2;
  }
  if (contents[index] === "\n" || contents[index] === "\r") {
    return index + 1;
  }
  return index;
}

function parseBasicString(
  contents: string,
  start: number,
): { value: string; contentStart: number; contentEnd: number; end: number } | undefined {
  if (contents[start] !== '"') return undefined;
  let cursor = start + 1;
  let value = "";
  while (cursor < contents.length) {
    const ch = contents[cursor];
    if (ch === '"') {
      return { value, contentStart: start + 1, contentEnd: cursor, end: cursor + 1 };
    }
    if (isLineBreak(ch)) {
      return undefined;
    }
    if (ch === "\\") {
      const next = contents[cursor + 1];
      if (next === undefined) return undefined;
      switch (next) {
        case '"':
        case "\\":
          value += next;
          cursor += 2;
          break;
        case "b":
          value += "\b";
          cursor += 2;
          break;
        case "f":
          value += "\f";
          cursor += 2;
          break;
        case "n":
          value += "\n";
          cursor += 2;
          break;
        case "r":
          value += "\r";
          cursor += 2;
          break;
        case "t":
          value += "\t";
          cursor += 2;
          break;
        case "u": {
          const hex = contents.slice(cursor + 2, cursor + 6);
          if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return undefined;
          value += String.fromCodePoint(Number.parseInt(hex, 16));
          cursor += 6;
          break;
        }
        case "U": {
          const hex = contents.slice(cursor + 2, cursor + 10);
          if (!/^[0-9A-Fa-f]{8}$/.test(hex)) return undefined;
          const codePoint = Number.parseInt(hex, 16);
          if (codePoint > 0x10ffff) return undefined;
          value += String.fromCodePoint(codePoint);
          cursor += 10;
          break;
        }
        default:
          return undefined;
      }
      continue;
    }
    value += ch;
    cursor++;
  }
  return undefined;
}

function parseLiteralString(
  contents: string,
  start: number,
): { value: string; contentStart: number; contentEnd: number; end: number } | undefined {
  if (contents[start] !== "'") return undefined;
  let cursor = start + 1;
  while (cursor < contents.length) {
    const ch = contents[cursor];
    if (ch === "'") {
      return {
        value: contents.slice(start + 1, cursor),
        contentStart: start + 1,
        contentEnd: cursor,
        end: cursor + 1,
      };
    }
    if (isLineBreak(ch)) {
      return undefined;
    }
    cursor++;
  }
  return undefined;
}

function parseMultilineBasicString(
  contents: string,
  start: number,
): { value: string; contentStart: number; contentEnd: number; end: number } | undefined {
  if (!contents.startsWith('"""', start)) return undefined;
  let cursor = start + 3;
  if (contents[cursor] === "\r" && contents[cursor + 1] === "\n") {
    cursor += 2;
  } else if (contents[cursor] === "\n") {
    cursor += 1;
  }
  const contentStart = cursor;
  let value = "";
  while (cursor < contents.length) {
    if (contents.startsWith('"""', cursor)) {
      let quoteCount = 0;
      while (contents[cursor + quoteCount] === '"') {
        quoteCount++;
      }
      if (quoteCount <= 5) {
        const extraQuotes = quoteCount - 3;
        value += '"'.repeat(extraQuotes);
        return {
          value,
          contentStart,
          contentEnd: cursor + extraQuotes,
          end: cursor + quoteCount,
        };
      }
      return undefined;
    }
    const ch = contents[cursor];
    if (ch === "\\") {
      const next = contents[cursor + 1];
      if (next === undefined) return undefined;
      if (isHorizontalWhitespace(next) || isLineBreak(next)) {
        let trimCursor = skipHorizontalWhitespace(contents, cursor + 1);
        if (isLineBreak(contents[trimCursor])) {
          while (
            trimCursor < contents.length &&
            (isHorizontalWhitespace(contents[trimCursor]) || isLineBreak(contents[trimCursor]))
          ) {
            trimCursor++;
          }
          cursor = trimCursor;
          continue;
        }
        return undefined;
      }
      if (next === "u") {
        const hex = contents.slice(cursor + 2, cursor + 6);
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return undefined;
        value += String.fromCodePoint(Number.parseInt(hex, 16));
        cursor += 6;
      } else if (next === "U") {
        const hex = contents.slice(cursor + 2, cursor + 10);
        if (!/^[0-9A-Fa-f]{8}$/.test(hex)) return undefined;
        const codePoint = Number.parseInt(hex, 16);
        if (codePoint > 0x10ffff) return undefined;
        value += String.fromCodePoint(codePoint);
        cursor += 10;
      } else {
        const parsed = parseBasicString(`"\\${next}"`, 0);
        if (parsed === undefined) return undefined;
        value += parsed.value;
        cursor += 2;
      }
      continue;
    }
    value += ch;
    cursor++;
  }
  return undefined;
}

function parseMultilineLiteralString(
  contents: string,
  start: number,
): { value: string; contentStart: number; contentEnd: number; end: number } | undefined {
  if (!contents.startsWith("'''", start)) return undefined;
  let cursor = start + 3;
  if (contents[cursor] === "\r" && contents[cursor + 1] === "\n") {
    cursor += 2;
  } else if (contents[cursor] === "\n") {
    cursor += 1;
  }
  const contentStart = cursor;
  while (cursor < contents.length) {
    if (contents.startsWith("'''", cursor)) {
      let quoteCount = 0;
      while (contents[cursor + quoteCount] === "'") {
        quoteCount++;
      }
      if (quoteCount <= 5) {
        const extraQuotes = quoteCount - 3;
        return {
          value: contents.slice(contentStart, cursor + extraQuotes),
          contentStart,
          contentEnd: cursor + extraQuotes,
          end: cursor + quoteCount,
        };
      }
      return undefined;
    }
    cursor++;
  }
  return undefined;
}

function parseStringValue(
  contents: string,
  start: number,
):
  | {
      value: string;
      contentStart: number;
      contentEnd: number;
      end: number;
      quoteStyle: QuoteStyle;
    }
  | undefined {
  if (contents.startsWith('"""', start)) {
    const parsed = parseMultilineBasicString(contents, start);
    return parsed ? { ...parsed, quoteStyle: "multiline-basic" } : undefined;
  }
  if (contents.startsWith("'''", start)) {
    const parsed = parseMultilineLiteralString(contents, start);
    return parsed ? { ...parsed, quoteStyle: "multiline-literal" } : undefined;
  }
  if (contents[start] === '"') {
    const parsed = parseBasicString(contents, start);
    return parsed ? { ...parsed, quoteStyle: "basic" } : undefined;
  }
  if (contents[start] === "'") {
    const parsed = parseLiteralString(contents, start);
    return parsed ? { ...parsed, quoteStyle: "literal" } : undefined;
  }
  return undefined;
}

function parseDottedKey(
  contents: string,
  start: number,
): { segments: string[]; end: number } | undefined {
  const segments: string[] = [];
  let cursor = start;
  while (cursor < contents.length) {
    cursor = skipHorizontalWhitespace(contents, cursor);
    const ch = contents[cursor];
    if (ch === '"') {
      const parsed = parseBasicString(contents, cursor);
      if (!parsed) return undefined;
      segments.push(parsed.value);
      cursor = parsed.end;
    } else if (ch === "'") {
      const parsed = parseLiteralString(contents, cursor);
      if (!parsed) return undefined;
      segments.push(parsed.value);
      cursor = parsed.end;
    } else if (isBareKeyChar(ch)) {
      const keyStart = cursor;
      while (cursor < contents.length && isBareKeyChar(contents[cursor])) {
        cursor++;
      }
      segments.push(contents.slice(keyStart, cursor));
    } else {
      return undefined;
    }

    cursor = skipHorizontalWhitespace(contents, cursor);
    if (contents[cursor] === ".") {
      cursor++;
      continue;
    }
    break;
  }
  return segments.length > 0 ? { segments, end: cursor } : undefined;
}

function skipValue(contents: string, start: number): number {
  let cursor = start;
  let bracketDepth = 0;
  let braceDepth = 0;
  while (cursor < contents.length) {
    const ch = contents[cursor];
    if (ch === '"' || ch === "'") {
      const parsed = parseStringValue(contents, cursor);
      if (parsed) {
        cursor = parsed.end;
        continue;
      }
      return skipToLineEnd(contents, cursor);
    }
    if (ch === "#") {
      cursor = skipToLineEnd(contents, cursor);
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      cursor++;
      continue;
    }
    if (ch === "]") {
      if (bracketDepth > 0) bracketDepth--;
      cursor++;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      cursor++;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) braceDepth--;
      cursor++;
      continue;
    }
    if (isLineBreak(ch) && bracketDepth === 0 && braceDepth === 0) {
      return cursor;
    }
    cursor++;
  }
  return cursor;
}

function isEndOfLineOrComment(contents: string, start: number): boolean {
  const cursor = skipHorizontalWhitespace(contents, start);
  return cursor >= contents.length || isLineBreak(contents[cursor]) || contents[cursor] === "#";
}

function locatePythonProjectVersion(contents: string): VersionLocation {
  let cursor = contents.startsWith("\uFEFF") ? 1 : 0;
  let foundProject = false;
  let inProject = false;

  while (cursor < contents.length) {
    cursor = skipHorizontalWhitespace(contents, cursor);
    if (cursor >= contents.length) break;

    const ch = contents[cursor];
    if (isLineBreak(ch)) {
      cursor = skipLineBreak(contents, cursor);
      continue;
    }
    if (ch === "#") {
      cursor = skipLineBreak(contents, skipToLineEnd(contents, cursor));
      continue;
    }

    if (ch === "[") {
      const isArrayTable = contents[cursor + 1] === "[";
      const headerStart = cursor + (isArrayTable ? 2 : 1);
      const key = parseDottedKey(contents, headerStart);
      if (key !== undefined) {
        const afterKey = skipHorizontalWhitespace(contents, key.end);
        const closed = isArrayTable
          ? contents.startsWith("]]", afterKey)
          : contents[afterKey] === "]";
        const afterClose = afterKey + (isArrayTable ? 2 : 1);
        if (closed && isEndOfLineOrComment(contents, afterClose)) {
          inProject = !isArrayTable && key.segments.length === 1 && key.segments[0] === "project";
          if (inProject) {
            foundProject = true;
          }
          cursor = skipLineBreak(contents, skipToLineEnd(contents, afterClose));
          continue;
        }
      }
      cursor = skipLineBreak(contents, skipToLineEnd(contents, cursor));
      continue;
    }

    const key = parseDottedKey(contents, cursor);
    if (key !== undefined) {
      const afterKey = skipHorizontalWhitespace(contents, key.end);
      if (contents[afterKey] === "=") {
        const valueStart = skipHorizontalWhitespace(contents, afterKey + 1);
        if (inProject && key.segments.length === 1 && key.segments[0] === "version") {
          const parsed = parseStringValue(contents, valueStart);
          if (
            parsed !== undefined &&
            parsed.value.length > 0 &&
            isEndOfLineOrComment(contents, parsed.end)
          ) {
            return {
              value: parsed.value,
              start: parsed.contentStart,
              end: parsed.contentEnd,
              quoteStart: valueStart,
              quoteEnd: parsed.end,
              quoteStyle: parsed.quoteStyle,
            };
          }
        }
        cursor = skipLineBreak(contents, skipValue(contents, valueStart));
        continue;
      }
    }

    cursor = skipLineBreak(contents, skipToLineEnd(contents, cursor));
  }

  if (!foundProject) {
    throw new Error("Could not find the [project] section in pyproject.toml");
  }
  throw new Error("Could not find the Python project version in pyproject.toml");
}

function escapeBasicString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function readPythonProjectVersion(contents: string): string {
  return locatePythonProjectVersion(contents).value;
}

export function updatePythonProjectVersion(contents: string, nextVersion: string): string {
  if (nextVersion.length === 0 || hasControlChar(nextVersion)) {
    throw new Error(`Invalid Python project version: ${JSON.stringify(nextVersion)}`);
  }
  const current = locatePythonProjectVersion(contents);
  switch (current.quoteStyle) {
    case "basic":
      return `${contents.slice(0, current.start)}${escapeBasicString(nextVersion)}${contents.slice(current.end)}`;
    case "literal":
      if (nextVersion.includes("'")) {
        return `${contents.slice(0, current.quoteStart)}"${escapeBasicString(nextVersion)}"${contents.slice(current.quoteEnd)}`;
      }
      return `${contents.slice(0, current.start)}${nextVersion}${contents.slice(current.end)}`;
    case "multiline-basic":
    case "multiline-literal":
      return `${contents.slice(0, current.quoteStart)}"${escapeBasicString(nextVersion)}"${contents.slice(current.quoteEnd)}`;
    default: {
      const exhaustive: never = current.quoteStyle;
      throw new Error(`Unhandled quote style: ${String(exhaustive)}`);
    }
  }
}
