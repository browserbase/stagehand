import camelcaseKeys from "camelcase-keys";
import snakecaseKeys from "snakecase-keys";
import { z } from "zod/v4";

// Wire keys are ASCII protocol identifiers, so case them the same way in every locale.
// Without this, a Turkish or Azerbaijani host turns `pageId` into `page_ıd`.
const snakecaseParsingOptions = { locale: false } as const;

const defaultOpaqueKeys = new Set([
  "headers",
  "variables",
  "attributes",
  "body",
  "data",
  "userMetadata",
]);

// camelcase-keys cannot recover consecutive API acronyms from snake_case on its own.
const apiAcronymWireKeys: Readonly<Record<string, string>> = {
  base_url: "base_URL",
  prefer_css_page_size: "prefer_CSS_page_size",
};

export type WireCasingOptions = {
  /** API-side map containers whose ID keys stay unchanged while their values are cased. */
  readonly preserveMapKeys?: readonly string[];
  /** API-side container keys whose nested, user-controlled keys must retain their casing. */
  readonly opaqueKeys?: readonly string[];
  /**
   * API-side container keys whose nested fields use normal protocol casing,
   * even when the key is opaque by default.
   */
  readonly transformKeys?: readonly string[];
};

export function wireSchema<TSchema extends z.ZodType>(
  schema: TSchema,
  options: WireCasingOptions = {},
): z.ZodType<z.output<TSchema>, unknown> {
  return z.preprocess(
    (value) =>
      options.preserveMapKeys?.length
        ? caseMappedValue(value, options, "api")
        : isCaseable(value)
          ? camelcaseKeys(preserveApiAcronyms(value, options.opaqueKeys), {
              deep: true,
              preserveConsecutiveUppercase: true,
              stopPaths: findOpaquePaths(value, options),
            })
          : value,
    schema,
  );
}

export function encodeWireValue(value: unknown, options: WireCasingOptions = {}) {
  const opaqueKeys = resolveOpaqueKeys(options);
  return z.json().parse(
    options.preserveMapKeys?.length
      ? caseMappedValue(value, options, "wire")
      : isCaseable(value)
        ? snakecaseKeys(value, {
            deep: true,
            parsingOptions: snakecaseParsingOptions,
            shouldRecurse: (key) => !opaqueKeys.has(String(key)),
          })
        : value,
  );
}

/** Preserve exactly the map's keys, not the protocol fields inside each map value. */
function caseMappedValue(value: unknown, options: WireCasingOptions, direction: "api" | "wire") {
  const opaqueKeys = resolveOpaqueKeys(options);
  const mapKeys = new Set(options.preserveMapKeys);
  const apiKey = (key: string) =>
    Object.keys(
      camelcaseKeys(
        {
          [Object.hasOwn(apiAcronymWireKeys, key) ? apiAcronymWireKeys[key]! : key]: null,
        },
        { preserveConsecutiveUppercase: true },
      ),
    )[0]!;

  function visit(entry: unknown, preserveKeys = false): unknown {
    if (Array.isArray(entry)) return entry.map((item) => visit(item));
    if (!isRecord(entry)) return entry;
    return Object.fromEntries(
      Object.entries(entry).map(([key, child]) => {
        if (preserveKeys) return [key, visit(child)];
        const name = direction === "api" ? apiKey(key) : key;
        const outputKey = direction === "api" ? name : toWirePropertyName(key);
        return [outputKey, opaqueKeys.has(name) ? child : visit(child, mapKeys.has(name))];
      }),
    );
  }

  return visit(value);
}

export function toWireJsonSchema(
  value: unknown,
  preservedPropertyNames: ReadonlySet<string> = new Set(),
): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => toWireJsonSchema(entry, preservedPropertyNames));
  }
  if (!isRecord(value)) return value;

  const renamed = Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      toWireJsonSchema(entry, preservedPropertyNames),
    ]),
  );
  const properties = value.properties;

  if (isRecord(properties)) {
    renamed.properties = Object.fromEntries(
      Object.entries(properties).map(([key, entry]) => [
        preservedPropertyNames.has(key) ? key : toWirePropertyName(key),
        toWireJsonSchema(entry, preservedPropertyNames),
      ]),
    );
  }

  if (Array.isArray(value.required)) {
    renamed.required = value.required
      .filter((key): key is string => typeof key === "string")
      .map((key) => (preservedPropertyNames.has(key) ? key : toWirePropertyName(key)));
  }

  return renamed;
}

function toWirePropertyName(key: string): string {
  if (key.startsWith("$") || key.startsWith("_")) return key;
  return (
    Object.keys(
      snakecaseKeys({ [key]: null }, { deep: false, parsingOptions: snakecaseParsingOptions }),
    )[0] ?? key
  );
}

function findOpaquePaths(value: unknown, options: WireCasingOptions = {}): string[] {
  const paths: string[] = [];
  const opaqueKeys = new Set(
    Object.keys(
      snakecaseKeys(Object.fromEntries([...resolveOpaqueKeys(options)].map((key) => [key, null])), {
        parsingOptions: snakecaseParsingOptions,
      }),
    ),
  );

  function visit(entry: unknown, path: string): void {
    if (Array.isArray(entry)) {
      entry.forEach((item) => visit(item, path));
      return;
    }
    if (!isRecord(entry)) return;

    for (const [key, child] of Object.entries(entry)) {
      const childPath = path ? `${path}.${key}` : key;
      if (opaqueKeys.has(key)) {
        paths.push(childPath);
      } else {
        visit(child, childPath);
      }
    }
  }

  visit(value, "");
  return paths;
}

function resolveOpaqueKeys(options: WireCasingOptions): Set<string> {
  const opaqueKeys = new Set([...defaultOpaqueKeys, ...(options.opaqueKeys ?? [])]);
  for (const key of options.transformKeys ?? []) {
    opaqueKeys.delete(key);
  }
  return opaqueKeys;
}

function preserveApiAcronyms(
  value: Record<string, unknown> | Record<string, unknown>[],
  additionalOpaqueKeys: readonly string[] = [],
): Record<string, unknown> | Record<string, unknown>[] {
  const opaqueKeys = new Set(
    Object.keys(
      snakecaseKeys(
        Object.fromEntries(
          [...defaultOpaqueKeys, ...additionalOpaqueKeys].map((key) => [key, null]),
        ),
        { parsingOptions: snakecaseParsingOptions },
      ),
    ),
  );

  function visit(entry: unknown): unknown {
    if (Array.isArray(entry)) return entry.map(visit);
    if (!isRecord(entry)) return entry;
    return Object.fromEntries(
      Object.entries(entry).map(([key, child]) => [
        Object.hasOwn(apiAcronymWireKeys, key) ? apiAcronymWireKeys[key] : key,
        opaqueKeys.has(key) ? child : visit(child),
      ]),
    );
  }

  return visit(value) as Record<string, unknown> | Record<string, unknown>[];
}

function isCaseable(value: unknown): value is Record<string, unknown> | Record<string, unknown>[] {
  return isRecord(value) || (Array.isArray(value) && value.every(isRecord));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
