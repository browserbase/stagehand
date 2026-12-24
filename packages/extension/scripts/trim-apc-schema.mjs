// Dependency names & declaration spans come from protoc, not a second proto parser.
export function trimApcSchema(source, file) {
  if (file.dependency.length || file.service.length || file.extension.length) {
    throw new Error("APC trimming expects a self-contained schema without services or extensions");
  }
  const declarations = new Map();
  const owners = new Map();
  function register(message, name, owner) {
    owners.set(name, owner);
    for (const nested of message.nestedType) register(nested, `${name}.${nested.name}`, owner);
    for (const enumeration of message.enumType) owners.set(`${name}.${enumeration.name}`, owner);
  }
  for (const [kind, entries] of [
    [4, file.messageType],
    [5, file.enumType],
  ]) {
    entries.forEach((entry, index) => {
      const name = `.${file.package}.${entry.name}`;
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
  visit(`.${file.package}.AnnotatedPageContent`);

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
      if (column !== 0 || lines[end].slice(endColumn).trim()) {
        throw new Error(`APC declaration must occupy complete lines: ${name}`);
      }
      let first = start;
      while (
        first > 0 &&
        (!lines[first - 1].trim() || lines[first - 1].trimStart().startsWith("//"))
      )
        first--;
      return { name, first, end };
    })
    .sort((a, b) => a.first - b.first);
  const header = lines.slice(0, blocks[0].first).join("\n").trimEnd();
  return (
    header +
    "\n\n// Generated APC dependency subset; regenerate with scripts/generate-apc.mjs --upstream=<path>.\n\n" +
    blocks
      .filter(({ name }) => retained.has(name))
      .map(({ first, end }) =>
        lines
          .slice(first, end + 1)
          .join("\n")
          .trim(),
      )
      .join("\n\n") +
    "\n"
  );
}
