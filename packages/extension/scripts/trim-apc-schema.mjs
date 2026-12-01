// Dependency names & declaration spans come from protoc, not a second proto parser.
const GENERATED_BANNER =
  "// Generated APC dependency subset; regenerate with scripts/generate-apc.mjs --upstream=<path>.";

export function trimApcSchema(source, file) {
  if (file.dependency.length || file.service.length || file.extension.length) {
    throw new Error("APC trimming expects a self-contained schema without services or extensions");
  }
  const packagePrefix = file.package ? `.${file.package}` : "";
  const declarations = new Map();
  const owners = new Map();
  function register(message, name, owner) {
    if (message.extension?.length) {
      throw new Error(
        "APC trimming expects a self-contained schema without services or extensions",
      );
    }
    owners.set(name, owner);
    for (const nested of message.nestedType) register(nested, `${name}.${nested.name}`, owner);
    for (const enumeration of message.enumType) owners.set(`${name}.${enumeration.name}`, owner);
  }
  for (const [kind, entries] of [
    [4, file.messageType],
    [5, file.enumType],
  ]) {
    entries.forEach((entry, index) => {
      const name = `${packagePrefix}.${entry.name}`;
      declarations.set(name, { kind, index, entry });
      if (kind === 4) register(entry, name, name);
      else owners.set(name, name);
    });
  }
  const retained = new Set();
  function visit(name) {
    const owner = owners.get(name);
    if (!owner) throw new Error(`Unknown APC dependency: ${name}`);
    if (retained.has(owner)) return;
    retained.add(owner);
    const declaration = declarations.get(owner);
    function fields(message) {
      for (const field of message.field) if (field.typeName) visit(field.typeName);
      for (const nested of message.nestedType) fields(nested);
    }
    if (declaration.kind === 4) fields(declaration.entry);
  }
  visit(`${packagePrefix}.AnnotatedPageContent`);

  const lines = source.split("\n");
  const blocks = [...declarations]
    .map(([name, declaration]) => {
      const location = file.sourceCodeInfo?.location.find(
        ({ path }) =>
          path.length === 2 && path[0] === declaration.kind && path[1] === declaration.index,
      );
      if (!location) throw new Error(`Missing protoc source span for ${name}`);
      const [start, column] = location.span;
      const end = location.span.length === 3 ? start : location.span[2];
      const endColumn = location.span.at(-1);
      if (
        start < 0 ||
        end < start ||
        end >= lines.length ||
        column !== 0 ||
        lines[end].slice(endColumn).trim()
      ) {
        throw new Error(`APC declaration must occupy complete lines: ${name}`);
      }
      let first = start;
      while (
        first > 0 &&
        lines[first - 1].trim() !== GENERATED_BANNER &&
        (!lines[first - 1].trim() || lines[first - 1].trimStart().startsWith("//"))
      )
        first--;
      return { name, first, end };
    })
    .sort((a, b) => a.first - b.first);
  const headerLines = lines.slice(0, blocks[0].first);
  while (headerLines.length > 0 && !headerLines.at(-1).trim()) headerLines.pop();
  if (headerLines.at(-1)?.trim() === GENERATED_BANNER) {
    headerLines.pop();
    while (headerLines.length > 0 && !headerLines.at(-1).trim()) headerLines.pop();
  }
  const header = headerLines.join("\n").trimEnd();
  const body = blocks
    .filter(({ name }) => retained.has(name))
    .map(({ first, end }) =>
      lines
        .slice(first, end + 1)
        .join("\n")
        .trim(),
    )
    .join("\n\n");
  return `${header ? `${header}\n\n` : ""}${GENERATED_BANNER}\n\n${body}\n`;
}
