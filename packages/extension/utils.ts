import { z } from "zod/v4";
import { ZodPathSegments } from "./types/private/internal.js";

const ID_PATTERN = /^\d+-\d+$/;
const TUPLE_REST_SEGMENT_PATTERN = /^\*:(\d+)$/;
const ID_DESCRIPTION_BASE =
  "This field must be the element-ID in the form 'frameId-backendId' " + '(e.g. "0-432").';

const TYPE_NAME_MAP: Record<string, string> = {
  string: "string",
  number: "number",
  boolean: "boolean",
  object: "object",
  array: "array",
  tuple: "tuple",
  union: "union",
  intersection: "intersection",
  optional: "optional",
  nullable: "nullable",
  literal: "literal",
  enum: "enum",
  default: "default",
  pipe: "pipe",
};

function getZodDef(schema: z.ZodType) {
  return (schema as unknown as SchemaInternals)._zod?.def as Record<string, unknown> | undefined;
}

function getZodBag(schema: z.ZodType) {
  return (schema as unknown as SchemaInternals)._zod?.bag as Record<string, unknown> | undefined;
}

function getObjectShape(schema: z.ZodType): Record<string, z.ZodType> | undefined {
  return getZodDef(schema)?.shape as Record<string, z.ZodType> | undefined;
}

function getArrayElement(schema: z.ZodType): z.ZodType | undefined {
  return getZodDef(schema)?.element as z.ZodType | undefined;
}

function getTupleDef(schema: z.ZodType): {
  items?: z.ZodType[];
  rest?: z.ZodType | null;
} {
  const def = getZodDef(schema);
  return {
    items: Array.isArray(def?.items) ? (def.items as z.ZodType[]) : undefined,
    rest: (def?.rest as z.ZodType | null | undefined) ?? null,
  };
}

function getDefaultDef(schema: z.ZodType): {
  innerType?: z.ZodType;
  defaultValue?: () => unknown;
} {
  const def = getZodDef(schema);
  if (!def) {
    return {};
  }
  return {
    innerType: def.innerType as z.ZodType | undefined,
    defaultValue: "defaultValue" in def ? () => def.defaultValue : undefined,
  };
}

function getInnerType(schema: z.ZodType): z.ZodType | undefined {
  return getZodDef(schema)?.innerType as z.ZodType | undefined;
}

function getUnionOptions(schema: z.ZodType): z.ZodType[] | undefined {
  const options = getZodDef(schema)?.options;
  return Array.isArray(options) ? (options as z.ZodType[]) : undefined;
}

function getIntersectionSides(schema: z.ZodType): {
  left?: z.ZodType;
  right?: z.ZodType;
} {
  const def = getZodDef(schema);
  return {
    left: def?.left as z.ZodType | undefined,
    right: def?.right as z.ZodType | undefined,
  };
}

function getStringChecks(schema: z.ZodType): unknown[] {
  const checks = getZodDef(schema)?.checks;
  return Array.isArray(checks) ? checks : [];
}

function getStringFormat(schema: z.ZodType): string | undefined {
  const bagFormat = getZodBag(schema)?.format;
  if (typeof bagFormat === "string") {
    return bagFormat;
  }
  const format = getZodDef(schema)?.format;
  if (typeof format === "string") {
    return format;
  }
  return undefined;
}

function getPipeEndpoints(schema: z.ZodType): {
  in?: z.ZodType;
  out?: z.ZodType;
} {
  const def = getZodDef(schema);
  if (def?.in || def?.out) {
    return {
      in: def?.in as z.ZodType | undefined,
      out: def?.out as z.ZodType | undefined,
    };
  }
  return {};
}

type SchemaInternals = {
  _zod?: { def?: Record<string, unknown>; bag?: Record<string, unknown> };
};

export function validateZodSchema(schema: z.ZodType, data: unknown) {
  const result = schema.safeParse(data);

  if (result.success) {
    return true;
  }
  throw result.error;
}

export function stripModelProvider(modelId: string): string {
  return modelId.includes("/") ? modelId.slice(modelId.indexOf("/") + 1) : modelId;
}

export function getZodType(schema: z.ZodType): string {
  const schemaWithDef = schema as unknown as SchemaInternals & {
    _zod?: { def?: { type?: string } };
  };
  const rawType = schemaWithDef._zod?.def?.type as string | undefined;

  if (!rawType) {
    return "unknown";
  }

  return TYPE_NAME_MAP[rawType] ?? rawType;
}

export function transformSchema(
  schema: z.ZodType,
  currentPath: Array<string | number>,
): [z.ZodType, ZodPathSegments[]] {
  return transformSchemaWithDefaults(schema, currentPath, []);
}

function transformSchemaWithDefaults(
  schema: z.ZodType,
  currentPath: Array<string | number>,
  defaultValues: unknown[],
): [z.ZodType, ZodPathSegments[]] {
  if (isKind(schema, "string")) {
    const checks = getStringChecks(schema);
    const format = getStringFormat(schema);
    const hasUrlCheck =
      checks.some((check) => {
        const candidate = check as {
          kind?: string;
          format?: string;
          _zod?: { def?: { check?: string; format?: string } };
        };
        return (
          candidate.kind === "url" ||
          candidate.format === "url" ||
          candidate._zod?.def?.check === "url" ||
          candidate._zod?.def?.format === "url"
        );
      }) || format === "url";

    if (hasUrlCheck) {
      return [makeUrlIdOrDefaultSchema(schema, defaultValues), [{ segments: [] }]];
    }
    return [schema, []];
  }

  if (isKind(schema, "object")) {
    const shape = getObjectShape(schema);
    if (!shape) {
      return [schema, []];
    }
    const newShape: Record<string, z.ZodType> = {};
    const urlPaths: ZodPathSegments[] = [];
    let changed = false;

    for (const key of Object.keys(shape)) {
      const child = shape[key];
      const childDefaults: unknown[] = [];
      for (const value of defaultValues) {
        if (
          value &&
          typeof value === "object" &&
          !Array.isArray(value) &&
          Object.prototype.hasOwnProperty.call(value, key)
        ) {
          childDefaults.push((value as Record<string, unknown>)[key]);
        }
      }
      const [transformedChild, childPaths] = transformSchemaWithDefaults(
        child,
        [...currentPath, key],
        childDefaults,
      );
      if (transformedChild !== child) {
        changed = true;
      }
      newShape[key] = transformedChild;
      childPaths.forEach((cp) => {
        urlPaths.push({ segments: [key, ...cp.segments] });
      });
    }

    if (changed) {
      return [preserveDescription(schema, z.object(newShape)), urlPaths];
    }
    return [schema, urlPaths];
  }

  if (isKind(schema, "array")) {
    const itemType = getArrayElement(schema);
    if (!itemType) {
      return [schema, []];
    }
    const itemDefaults: unknown[] = [];
    for (const value of defaultValues) {
      if (Array.isArray(value)) {
        itemDefaults.push(...value);
      }
    }
    const [transformedItem, childPaths] = transformSchemaWithDefaults(
      itemType,
      [...currentPath, "*"],
      itemDefaults,
    );
    const arrayPaths: ZodPathSegments[] = childPaths.map((cp) => ({
      segments: ["*", ...cp.segments],
    }));
    if (transformedItem !== itemType) {
      return [preserveDescription(schema, z.array(transformedItem)), arrayPaths];
    }
    return [schema, arrayPaths];
  }

  if (isKind(schema, "tuple")) {
    const { items, rest } = getTupleDef(schema);
    if (!items) {
      return [schema, []];
    }
    const newItems: z.ZodType[] = [];
    const tuplePaths: ZodPathSegments[] = [];
    let changed = false;

    items.forEach((item, idx) => {
      const itemDefaults: unknown[] = [];
      for (const value of defaultValues) {
        if (Array.isArray(value) && idx < value.length) {
          itemDefaults.push(value[idx]);
        }
      }
      const [transformedItem, childPaths] = transformSchemaWithDefaults(
        item,
        [...currentPath, idx],
        itemDefaults,
      );
      if (transformedItem !== item) {
        changed = true;
      }
      newItems.push(transformedItem);
      childPaths.forEach((cp) => {
        tuplePaths.push({ segments: [idx, ...cp.segments] });
      });
    });

    let transformedRest: z.ZodType | null = rest ?? null;
    if (rest) {
      const restSegment = `*:${items.length}`;
      const restDefaults: unknown[] = [];
      for (const value of defaultValues) {
        if (Array.isArray(value) && value.length > items.length) {
          restDefaults.push(...value.slice(items.length));
        }
      }
      const [newRest, restPaths] = transformSchemaWithDefaults(
        rest,
        [...currentPath, restSegment],
        restDefaults,
      );
      if (newRest !== rest) {
        changed = true;
      }
      transformedRest = newRest;
      restPaths.forEach((cp) => {
        tuplePaths.push({ segments: [restSegment, ...cp.segments] });
      });
    }

    if (changed) {
      const tupleItems = newItems as unknown as [z.ZodType, ...z.ZodType[]];
      const rebuilt = transformedRest ? z.tuple(tupleItems, transformedRest) : z.tuple(tupleItems);
      return [preserveDescription(schema, rebuilt), tuplePaths];
    }
    return [schema, tuplePaths];
  }

  if (isKind(schema, "union")) {
    const unionOptions = getUnionOptions(schema);
    if (!unionOptions || unionOptions.length === 0) {
      return [schema, []];
    }
    const newOptions: z.ZodType[] = [];
    let changed = false;
    let allPaths: ZodPathSegments[] = [];

    unionOptions.forEach((option, idx) => {
      const [newOption, childPaths] = transformSchemaWithDefaults(
        option,
        [...currentPath, `union_${idx}`],
        defaultValues,
      );
      if (newOption !== option) {
        changed = true;
      }
      newOptions.push(newOption);
      allPaths = [...allPaths, ...childPaths];
    });

    if (changed) {
      return [
        preserveDescription(
          schema,
          z.union(newOptions as unknown as [z.ZodType, z.ZodType, ...z.ZodType[]]),
        ),
        allPaths,
      ];
    }
    return [schema, allPaths];
  }

  if (isKind(schema, "intersection")) {
    const { left, right } = getIntersectionSides(schema);
    if (!left || !right) {
      return [schema, []];
    }
    const [newLeft, leftPaths] = transformSchemaWithDefaults(
      left,
      [...currentPath, "intersection_left"],
      defaultValues,
    );
    const [newRight, rightPaths] = transformSchemaWithDefaults(
      right,
      [...currentPath, "intersection_right"],
      defaultValues,
    );
    const changed = newLeft !== left || newRight !== right;
    const allPaths = [...leftPaths, ...rightPaths];
    if (changed) {
      return [preserveDescription(schema, z.intersection(newLeft, newRight)), allPaths];
    }
    return [schema, allPaths];
  }

  if (isKind(schema, "optional")) {
    const innerType = getInnerType(schema);
    if (!innerType) {
      return [schema, []];
    }
    const [inner, innerPaths] = transformSchemaWithDefaults(innerType, currentPath, defaultValues);
    if (inner !== innerType) {
      return [preserveDescription(schema, inner.optional()), innerPaths];
    }
    return [schema, innerPaths];
  }

  if (isKind(schema, "nullable")) {
    const innerType = getInnerType(schema);
    if (!innerType) {
      return [schema, []];
    }
    const [inner, innerPaths] = transformSchemaWithDefaults(innerType, currentPath, defaultValues);
    if (inner !== innerType) {
      return [preserveDescription(schema, inner.nullable()), innerPaths];
    }
    return [schema, innerPaths];
  }

  if (isKind(schema, "default")) {
    const { innerType, defaultValue } = getDefaultDef(schema);
    if (!innerType || !defaultValue) {
      return [schema, []];
    }
    const nextDefaults = [...defaultValues, defaultValue()];
    const [inner, innerPaths] = transformSchemaWithDefaults(innerType, currentPath, nextDefaults);
    if (inner !== innerType) {
      return [preserveDescription(schema, inner.default(defaultValue)), innerPaths];
    }
    return [schema, innerPaths];
  }

  if (isKind(schema, "pipe")) {
    const { in: inSchema, out: outSchema } = getPipeEndpoints(schema);
    if (!inSchema || !outSchema) {
      return [schema, []];
    }

    const [newIn, inPaths] = transformSchemaWithDefaults(inSchema, currentPath, defaultValues);
    const [newOut, outPaths] = transformSchemaWithDefaults(outSchema, currentPath, defaultValues);
    const allPaths = [...inPaths, ...outPaths];

    if (newIn !== inSchema || newOut !== outSchema) {
      const result = z.pipe(newIn as z.ZodType, newOut as z.ZodType) as z.ZodType;
      return [preserveDescription(schema, result), allPaths];
    }
    return [schema, allPaths];
  }

  return [schema, []];
}

export function injectUrls(
  obj: unknown,
  path: Array<string | number>,
  idToUrlMapping: Record<string, string>,
): void {
  if (path.length === 0) return;
  if (injectTupleRestUrls(obj, path, idToUrlMapping)) return;
  const toId = (value: unknown): string | undefined => {
    if (typeof value === "number") {
      return String(value);
    }
    if (typeof value === "string" && ID_PATTERN.test(value)) {
      return value;
    }
    return undefined;
  };
  const [key, ...rest] = path;

  if (key === "*") {
    if (Array.isArray(obj)) {
      if (rest.length === 0) {
        for (let i = 0; i < obj.length; i += 1) {
          const id = toId(obj[i]);
          if (id !== undefined) {
            obj[i] = idToUrlMapping[id] ?? "";
          }
        }
      } else {
        for (const item of obj) injectUrls(item, rest, idToUrlMapping);
      }
    }
    return;
  }

  if (obj && typeof obj === "object") {
    const record = obj as Record<string | number, unknown>;
    if (path.length === 1) {
      const fieldValue = record[key];
      const id = toId(fieldValue);
      if (id !== undefined) {
        record[key] = idToUrlMapping[id] ?? "";
      }
    } else {
      injectUrls(record[key], rest, idToUrlMapping);
    }
  }
}

function isKind(s: z.ZodType, kind: string): boolean {
  try {
    return getZodType(s) === kind;
  } catch {
    return false;
  }
}

function injectTupleRestUrls(
  obj: unknown,
  path: ZodPathSegments["segments"],
  idToUrlMapping: Record<string, string>,
): boolean {
  const [key, ...rest] = path;
  if (typeof key !== "string" || !Array.isArray(obj)) {
    return false;
  }
  const tupleRestMatch = TUPLE_REST_SEGMENT_PATTERN.exec(key);
  if (!tupleRestMatch) {
    return false;
  }
  const startIndex = Number(tupleRestMatch[1]);
  for (let i = startIndex; i < obj.length; i += 1) {
    injectUrls(obj, [i, ...rest], idToUrlMapping);
  }
  return true;
}

function makeUrlIdOrDefaultSchema(orig: z.ZodType, defaultValues: unknown[]): z.ZodType {
  const idSchema = makeIdStringSchema(orig);
  const allowedDefaults = Array.from(
    new Set(
      defaultValues.filter(
        (value): value is string => typeof value === "string" && !ID_PATTERN.test(value),
      ),
    ),
  );
  if (allowedDefaults.length === 0) {
    return idSchema;
  }
  return z.union([idSchema, z.literal(allowedDefaults)]);
}

function composeIdDescription(userDesc: string): string {
  return userDesc.trim().length > 0
    ? `${ID_DESCRIPTION_BASE} that follows this user-defined description: ${userDesc}`
    : ID_DESCRIPTION_BASE;
}

function hasFlattenedIdDescription(schema: z.ZodType): boolean {
  let current: z.ZodType | undefined = schema;
  while (current) {
    if (isKind(current, "optional") || isKind(current, "default")) {
      current = getInnerType(current);
      continue;
    }
    if (isKind(current, "pipe")) {
      current = getPipeEndpoints(current).out;
      continue;
    }
    return (
      isKind(current, "string") && Boolean(current.description?.startsWith(ID_DESCRIPTION_BASE))
    );
  }
  return false;
}

function preserveDescription(orig: z.ZodType, next: z.ZodType): z.ZodType {
  const desc = orig.description;
  if (desc === undefined) {
    return next;
  }
  return next.describe(hasFlattenedIdDescription(next) ? composeIdDescription(desc) : desc);
}

function makeIdStringSchema(orig: z.ZodType): z.ZodType {
  const userDesc = orig.description ?? "";
  return z.string().regex(ID_PATTERN).describe(composeIdDescription(userDesc));
}

export function hasModelProviderAuth(clientOptions: unknown): boolean {
  if (!clientOptions || typeof clientOptions !== "object") {
    return false;
  }

  const auth = (clientOptions as { auth?: unknown }).auth;
  return auth !== undefined && auth !== null;
}

export function getInheritableModelOptions<T extends object>(
  clientOptions: T | undefined,
): Partial<T> | undefined {
  if (!clientOptions) {
    return undefined;
  }

  const inheritableOptions = {
    ...(clientOptions as Record<string, unknown>),
  };
  delete inheritableOptions.apiKey;
  delete inheritableOptions.auth;

  return inheritableOptions as Partial<T>;
}

export function trimTrailingTextNode(path: string | undefined): string | undefined {
  return path?.replace(/\/text\(\)(\[\d+\])?$/iu, "");
}

export function toTitleCase(str: string): string {
  return str.replace(/\w\S*/g, (text) => text.charAt(0).toUpperCase() + text.substring(1));
}
