import { trace } from "@opentelemetry/api";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod/v4";
import type { LLMGenerateParams, LLMGenerateResult } from "@browserbasehq/stagehand-protocol/types";
import type { CacheClient } from "../clients/cacheClient.js";
import { Progress } from "../understudy/progress.js";
import { extract } from "../inference.js";
import { StagehandLogger } from "../logger.js";
import * as cacheService from "../services/cacheService.js";
import * as extractService from "../services/extractService.js";
import { injectUrls, transformSchema } from "../utils.js";

describe("extract inference", () => {
  it("runs extraction and completion metadata through structured LLM calls", async () => {
    const generate = vi.fn(async (params: LLMGenerateParams): Promise<LLMGenerateResult> => {
      const name = params.responseFormat?.type === "json_schema" && params.responseFormat.name;

      if (name === "Extraction") {
        return {
          role: "assistant" as const,
          content: { type: "text" as const, text: "structured extraction" },
          outputFormat: "json_schema" as const,
          structuredContent: { heading: "Example Domain" },
          usage: {
            inputTokens: 10,
            outputTokens: 4,
            totalTokens: 14,
            reasoningTokens: 1,
            cachedInputTokens: 2,
          },
        };
      }

      return {
        role: "assistant",
        content: { type: "text", text: "complete" },
        outputFormat: "json_schema",
        structuredContent: { progress: "The heading was extracted", completed: true },
        usage: {
          inputTokens: 3,
          outputTokens: 2,
          totalTokens: 5,
        },
      };
    });

    const result = await extract({
      instruction: "Extract the page heading",
      domElements: "[0-1] heading: Example Domain",
      schema: z.object({ heading: z.string() }),
      generate,
    });

    expect(result).toMatchObject({
      heading: "Example Domain",
      metadata: {
        progress: "The heading was extracted",
        completed: true,
      },
      prompt_tokens: 13,
      completion_tokens: 6,
      reasoning_tokens: 1,
      cached_input_tokens: 2,
    });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls[0]?.[0]).toMatchObject({
      responseFormat: { type: "json_schema", name: "Extraction" },
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: expect.stringContaining("[0-1] heading: Example Domain"),
          },
        },
      ],
    });
    expect(generate.mock.calls[1]?.[0]).toMatchObject({
      responseFormat: { type: "json_schema", name: "Metadata" },
    });
  });

  it("validates both structured LLM responses before returning data", async () => {
    const generate = vi.fn(async (): Promise<LLMGenerateResult> => ({
      role: "assistant",
      content: { type: "text", text: "invalid" },
      outputFormat: "json_schema",
      structuredContent: { heading: 42 },
    }));

    await expect(
      extract({
        instruction: "Extract the page heading",
        domElements: "[0-1] heading: Example Domain",
        schema: z.object({ heading: z.string() }),
        generate,
      }),
    ).rejects.toThrow();
  });

  it("sends a viewport PNG alongside the accessibility tree", async () => {
    const screenshot = {
      type: "image" as const,
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
    };
    const generate = vi.fn(async (params: LLMGenerateParams): Promise<LLMGenerateResult> =>
      structuredResult(
        params.responseFormat?.type === "json_schema" && params.responseFormat.name === "Extraction"
          ? { heading: "Screenshot heading" }
          : { progress: "The heading was extracted", completed: true },
      ),
    );

    await extract({
      instruction: "Extract the heading shown in the screenshot",
      domElements: "[0-1] heading",
      schema: z.object({ heading: z.string() }),
      generate,
      screenshot,
    });

    const extractionRequest = generate.mock.calls[0]?.[0];
    expect(extractionRequest?.systemPrompt).toContain("a screenshot of the current viewport");
    expect(extractionRequest?.messages).toStrictEqual([
      {
        role: "user",
        content: [
          {
            type: "text",
            text: expect.stringContaining(
              "Use the screenshot of the current viewport together with the accessibility tree",
            ),
          },
          screenshot,
        ],
      },
    ]);
    expect(generate.mock.calls[1]?.[0].messages).toEqual([
      expect.objectContaining({
        content: expect.objectContaining({ type: "text" }),
      }),
    ]);
  });
});

describe("extract service", () => {
  it("accepts recursive JSON Schemas sent by SDKs", () => {
    const schema = z.fromJSONSchema({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $defs: {
        node: {
          type: "object",
          properties: {
            value: { type: "string" },
            children: {
              type: "array",
              items: { $ref: "#/$defs/node" },
            },
          },
          required: ["value"],
          additionalProperties: false,
        },
      },
      $ref: "#/$defs/node",
    });

    const [transformed, urlPaths] = extractService.transformUrlStringsToNumericIds(schema);

    expect(urlPaths).toStrictEqual([]);
    expect(
      transformed.parse({
        value: "root",
        children: [{ value: "child", children: [] }],
      }),
    ).toStrictEqual({
      value: "root",
      children: [{ value: "child", children: [] }],
    });
    expect(z.toJSONSchema(transformed)).toMatchObject({
      type: "object",
      properties: {
        children: { items: { $ref: "#" } },
      },
    });
  });

  it("transforms nullable URL fields defaulting to null after a JSON Schema round trip", () => {
    const schema = z.fromJSONSchema(
      z
        .json()
        .parse(z.toJSONSchema(z.object({ link: z.url().nullable().default(null) }))) as Parameters<
        typeof z.fromJSONSchema
      >[0],
    );

    const [transformed, urlPaths] = extractService.transformUrlStringsToNumericIds(schema);
    const idToUrl = { "0-18": "https://docs.stagehand.dev" };

    expect(urlPaths).toStrictEqual([{ segments: ["link"] }]);

    const withId = transformed.parse({ link: "0-18" }) as Record<string, unknown>;
    for (const { segments } of urlPaths) {
      injectUrls(withId, segments, idToUrl);
    }
    expect(withId).toStrictEqual({ link: "https://docs.stagehand.dev" });

    const withNull = transformed.parse({ link: null }) as Record<string, unknown>;
    for (const { segments } of urlPaths) {
      injectUrls(withNull, segments, idToUrl);
    }
    expect(withNull).toStrictEqual({ link: null });

    const omitted = transformed.parse({}) as Record<string, unknown>;
    for (const { segments } of urlPaths) {
      injectUrls(omitted, segments, idToUrl);
    }
    expect(omitted).toStrictEqual({ link: null });

    const pydanticOptionalSchema = z.fromJSONSchema({
      type: "object",
      properties: {
        link: {
          anyOf: [{ type: "string", format: "uri" }, { type: "null" }],
          default: null,
        },
      },
    });
    const [pydanticTransformed, pydanticPaths] =
      extractService.transformUrlStringsToNumericIds(pydanticOptionalSchema);
    expect(pydanticPaths).toStrictEqual([{ segments: ["link"] }]);
    const pydanticWithId = pydanticTransformed.parse({ link: "0-18" }) as Record<string, unknown>;
    for (const { segments } of pydanticPaths) {
      injectUrls(pydanticWithId, segments, idToUrl);
    }
    expect(pydanticWithId).toStrictEqual({ link: "https://docs.stagehand.dev" });
    expect(pydanticTransformed.parse({})).toStrictEqual({ link: null });
  });

  it("transforms URL fields with a URL string default while preserving the default when omitted", () => {
    const schema = z.fromJSONSchema(
      z
        .json()
        .parse(
          z.toJSONSchema(z.object({ link: z.url().default("https://example.com") })),
        ) as Parameters<typeof z.fromJSONSchema>[0],
    );

    const [transformed, urlPaths] = extractService.transformUrlStringsToNumericIds(schema);
    const idToUrl = { "0-18": "https://docs.stagehand.dev" };

    expect(urlPaths).toStrictEqual([{ segments: ["link"] }]);

    const withId = transformed.parse({ link: "0-18" }) as Record<string, unknown>;
    for (const { segments } of urlPaths) {
      injectUrls(withId, segments, idToUrl);
    }
    expect(withId).toStrictEqual({ link: "https://docs.stagehand.dev" });

    const omitted = transformed.parse({}) as Record<string, unknown>;
    for (const { segments } of urlPaths) {
      injectUrls(omitted, segments, idToUrl);
    }
    expect(omitted).toStrictEqual({ link: "https://example.com" });
  });

  it("transforms URL elements inside tuples without modifying non-URL tuple items", () => {
    const schema = z.fromJSONSchema(
      z
        .json()
        .parse(z.toJSONSchema(z.object({ pair: z.tuple([z.string(), z.url()]) }))) as Parameters<
        typeof z.fromJSONSchema
      >[0],
    );

    const [transformed, urlPaths] = extractService.transformUrlStringsToNumericIds(schema);
    const idToUrl = {
      "0-2": "https://should-not-replace.example.com",
      "0-18": "https://docs.stagehand.dev",
    };

    expect(urlPaths).toStrictEqual([{ segments: ["pair", 1] }]);

    const parsed = transformed.parse({ pair: ["0-2", "0-18"] }) as Record<string, unknown>;
    for (const { segments } of urlPaths) {
      injectUrls(parsed, segments, idToUrl);
    }
    expect(parsed).toStrictEqual({ pair: ["0-2", "https://docs.stagehand.dev"] });
  });

  it("transforms URL rest elements in tuples without clobbering fixed non-URL items", () => {
    const schema = z.fromJSONSchema(
      z
        .json()
        .parse(
          z.toJSONSchema(z.object({ items: z.tuple([z.string(), z.url()], z.url()) })),
        ) as Parameters<typeof z.fromJSONSchema>[0],
    );

    const [transformed, urlPaths] = extractService.transformUrlStringsToNumericIds(schema);
    const idToUrl = {
      "0-2": "https://should-not-replace.example.com",
      "0-18": "https://first.example.com",
      "0-19": "https://second.example.com",
      "0-20": "https://third.example.com",
    };

    expect(urlPaths).toStrictEqual([{ segments: ["items", 1] }, { segments: ["items", "*:2"] }]);

    const parsed = transformed.parse({
      items: ["0-2", "0-18", "0-19", "0-20"],
    }) as Record<string, unknown>;
    for (const { segments } of urlPaths) {
      injectUrls(parsed, segments, idToUrl);
    }
    expect(parsed).toStrictEqual({
      items: [
        "0-2",
        "https://first.example.com",
        "https://second.example.com",
        "https://third.example.com",
      ],
    });
  });

  it("leaves non-URL default fields untouched and does not inject ID-like values", () => {
    const schema = z.fromJSONSchema(
      z.json().parse(z.toJSONSchema(z.object({ label: z.string().default("0-18") }))) as Parameters<
        typeof z.fromJSONSchema
      >[0],
    );

    const [transformed, urlPaths] = extractService.transformUrlStringsToNumericIds(schema);
    const idToUrl = { "0-18": "https://should-not-replace.example.com" };

    expect(urlPaths).toStrictEqual([]);

    const omitted = transformed.parse({}) as Record<string, unknown>;
    for (const { segments } of urlPaths) {
      injectUrls(omitted, segments, idToUrl);
    }
    expect(omitted).toStrictEqual({ label: "0-18" });
  });

  it("extract() preserves URL defaults across multi-pass validation when fields are omitted", async () => {
    const runExtract = async (
      schema: Parameters<typeof extractService.extract>[0]["params"]["schema"],
      structuredContent: Extract<
        LLMGenerateResult,
        { outputFormat: "json_schema" }
      >["structuredContent"],
    ) => {
      const clientLLMGenerate = vi.fn(
        async (params: LLMGenerateParams): Promise<LLMGenerateResult> =>
          structuredResult(
            params.responseFormat?.type === "json_schema" &&
              params.responseFormat.name === "Extraction"
              ? structuredContent
              : { progress: "Extracted", completed: true },
          ),
      );

      return await extractService.extract({
        params: {
          pageId: "page-1",
          instruction: "Extract links",
          schema,
        },
        page: {
          captureSnapshot: async () => ({
            combinedTree: "[0-18] link: Docs",
            combinedXpathMap: {},
            combinedUrlMap: { "0-18": "https://docs.stagehand.dev" },
          }),
          screenshot: async () => new Uint8Array(),
        },
        model: { source: "client" },
        clientLLMGenerate,
        logger: testLogger(),
      });
    };

    const directDefaultSchema = z
      .json()
      .parse(z.toJSONSchema(z.object({ link: z.url().default("https://d.example/") })));
    expect((await runExtract(directDefaultSchema, {})).data).toStrictEqual({
      link: "https://d.example/",
    });
    expect((await runExtract(directDefaultSchema, { link: "0-18" })).data).toStrictEqual({
      link: "https://docs.stagehand.dev",
    });
    expect(
      (await runExtract(directDefaultSchema, { link: "https://other.example/" })).data,
    ).toStrictEqual({
      link: "https://other.example/",
    });
    await expect(runExtract(directDefaultSchema, { link: "not-a-url" })).rejects.toThrow();

    const nestedDefaultSchema = z.json().parse(
      z.toJSONSchema(
        z.object({
          info: z.object({ link: z.url() }).default({ link: "https://obj.example/" }),
          links: z.array(z.url()).default(["https://a.example/", "https://b.example/"]),
          items: z.array(z.object({ url: z.url() })).default([{ url: "https://item.example/" }]),
          pair: z.tuple([z.string(), z.url()]).default(["label", "https://tuple.example/"]),
          nullableLink: z.url().nullable().default(null),
        }),
      ),
    );
    expect((await runExtract(nestedDefaultSchema, {})).data).toStrictEqual({
      info: { link: "https://obj.example/" },
      links: ["https://a.example/", "https://b.example/"],
      items: [{ url: "https://item.example/" }],
      pair: ["label", "https://tuple.example/"],
      nullableLink: null,
    });
    expect(
      (
        await runExtract(nestedDefaultSchema, {
          info: { link: "0-18" },
          links: ["0-18"],
          items: [{ url: "0-18" }],
          pair: ["label", "0-18"],
          nullableLink: "0-18",
        })
      ).data,
    ).toStrictEqual({
      info: { link: "https://docs.stagehand.dev" },
      links: ["https://docs.stagehand.dev"],
      items: [{ url: "https://docs.stagehand.dev" }],
      pair: ["label", "https://docs.stagehand.dev"],
      nullableLink: "https://docs.stagehand.dev",
    });

    const rootDefaultSchema = z.json().parse(z.toJSONSchema(z.url().default("https://d.example/")));
    expect((await runExtract(rootDefaultSchema, {})).data).toBe("https://d.example/");

    const pydanticDefaultSchema = z.json().parse({
      type: "object",
      properties: {
        link: { type: "string", format: "uri", default: "https://d.example/" },
        nullableLink: {
          anyOf: [{ type: "string", format: "uri" }, { type: "null" }],
          default: null,
        },
      },
    });
    expect((await runExtract(pydanticDefaultSchema, {})).data).toStrictEqual({
      link: "https://d.example/",
      nullableLink: null,
    });
    expect(
      (await runExtract(pydanticDefaultSchema, { link: "0-18", nullableLink: "0-18" })).data,
    ).toStrictEqual({
      link: "https://docs.stagehand.dev",
      nullableLink: "https://docs.stagehand.dev",
    });
  });

  it("only interprets tuple rest segments on arrays in injectUrls", () => {
    const idToUrl = { "0-18": "https://docs.stagehand.dev" };
    const obj: Record<string, unknown> = { "*:2": "0-18" };
    injectUrls(obj, ["*:2"], idToUrl);
    expect(obj).toStrictEqual({ "*:2": "https://docs.stagehand.dev" });

    const nestedTuple: unknown[] = ["0-18", { url: "0-18" }, { url: "0-18" }];
    injectUrls(nestedTuple, ["*:1", "url"], idToUrl);
    expect(nestedTuple).toStrictEqual([
      "0-18",
      { url: "https://docs.stagehand.dev" },
      { url: "https://docs.stagehand.dev" },
    ]);
  });

  it("preserves descriptions on default, tuple, and wrapper schemas in the model-facing JSON Schema", async () => {
    const roundTripTransformJson = (schema: z.ZodType) => {
      const roundTripped = z.fromJSONSchema(
        z.json().parse(z.toJSONSchema(schema)) as Parameters<typeof z.fromJSONSchema>[0],
      );
      const [transformed] = extractService.transformUrlStringsToNumericIds(roundTripped);
      return z.toJSONSchema(transformed) as {
        properties?: Record<string, Record<string, unknown>>;
      };
    };

    const directTransformJson = (schema: z.ZodType) => {
      const [transformed] = extractService.transformUrlStringsToNumericIds(schema);
      return z.toJSONSchema(transformed) as {
        properties?: Record<string, Record<string, unknown>>;
      };
    };

    const defaultSchemas = [
      z.object({ link: z.url().default("https://example.com").describe("Primary link") }),
      z.object({ link: z.url().describe("Primary link").default("https://example.com") }),
    ];
    for (const schema of defaultSchemas) {
      const json = roundTripTransformJson(schema);
      expect(json.properties?.link?.description).toBe("Primary link");
      expect(json.properties?.link?.default).toBe("https://example.com");
      expect(json.properties?.link?.anyOf).toEqual([
        expect.objectContaining({
          type: "string",
          description: expect.stringContaining("element-ID"),
        }),
        { type: "string", format: "uri" },
      ]);
    }

    const nullableDefaultJson = roundTripTransformJson(
      z.object({ link: z.url().nullable().default(null).describe("Nullable link") }),
    );
    expect(nullableDefaultJson.properties?.link?.description).toBe("Nullable link");
    expect(nullableDefaultJson.properties?.link?.default).toBeNull();

    const idDefaultJson = roundTripTransformJson(
      z.object({ link: z.url().default("0-1").describe("ID default link") }),
    );
    expect(idDefaultJson.properties?.link?.description).toBe("ID default link");
    expect(idDefaultJson.properties?.link?.anyOf).toEqual([
      expect.objectContaining({
        type: "string",
        description: expect.stringContaining("element-ID"),
      }),
      { type: "string", format: "uri" },
    ]);

    const tupleJson = roundTripTransformJson(
      z.object({
        pair: z
          .tuple([z.string().describe("The label"), z.url().describe("The link")])
          .describe("Label and URL pair"),
        items: z.tuple([z.string()], z.url().describe("Extra link")).describe("Items tuple"),
        defaultPair: z
          .tuple([z.string(), z.url()])
          .default(["a", "https://example.com"])
          .describe("Default tuple"),
      }),
    );
    expect(tupleJson.properties?.pair).toMatchObject({
      description: "Label and URL pair",
      prefixItems: [
        expect.objectContaining({ description: "The label" }),
        expect.objectContaining({
          description: expect.stringContaining("The link"),
        }),
      ],
    });
    expect(tupleJson.properties?.items).toMatchObject({
      description: "Items tuple",
      items: expect.objectContaining({
        description: expect.stringContaining("Extra link"),
      }),
    });
    expect(tupleJson.properties?.defaultPair).toMatchObject({
      description: "Default tuple",
      default: ["a", "https://example.com"],
    });

    const siblingJson = directTransformJson(
      z.object({
        optionalLink: z.url().optional().describe("Optional link"),
        nullableLink: z.url().nullable().describe("Nullable link"),
        info: z.object({ link: z.url() }).describe("Info object"),
        links: z.array(z.url()).describe("List of links"),
        choice: z.union([z.url(), z.number()]).describe("URL or number"),
        combined: z
          .intersection(z.object({ link: z.url() }), z.object({ name: z.string() }))
          .describe("Combined object"),
        pipedLink: z.string().pipe(z.url()).describe("Piped link"),
      }),
    );
    expect(siblingJson.properties?.optionalLink?.description).toContain("element-ID");
    expect(siblingJson.properties?.optionalLink?.description).toContain("Optional link");
    expect(siblingJson.properties?.nullableLink?.description).toBe("Nullable link");
    expect(siblingJson.properties?.info?.description).toBe("Info object");
    expect(siblingJson.properties?.links?.description).toBe("List of links");
    expect(siblingJson.properties?.choice?.description).toBe("URL or number");
    expect(siblingJson.properties?.combined?.description).toBe("Combined object");
    expect(siblingJson.properties?.pipedLink?.description).toContain("element-ID");
    expect(siblingJson.properties?.pipedLink?.description).toContain("Piped link");

    const clientLLMGenerate = vi.fn(async (params: LLMGenerateParams): Promise<LLMGenerateResult> =>
      structuredResult(
        params.responseFormat?.type === "json_schema" && params.responseFormat.name === "Extraction"
          ? { pair: ["Docs", "0-18"] }
          : { progress: "Extracted", completed: true },
      ),
    );
    const result = await extractService.extract({
      params: {
        pageId: "page-1",
        instruction: "Extract described fields",
        schema: z.json().parse(
          z.toJSONSchema(
            z.object({
              link: z.url().default("https://example.com").describe("Primary link"),
              pair: z.tuple([z.string(), z.url()]).describe("Label and URL pair"),
            }),
          ),
        ),
      },
      page: {
        captureSnapshot: async () => ({
          combinedTree: "[0-18] link: Docs",
          combinedXpathMap: {},
          combinedUrlMap: { "0-18": "https://docs.stagehand.dev" },
        }),
        screenshot: async () => new Uint8Array(),
      },
      model: { source: "client" },
      clientLLMGenerate,
      logger: testLogger(),
    });

    const extractionResponseFormat = clientLLMGenerate.mock.calls[0]?.[0].responseFormat;
    expect(extractionResponseFormat?.type).toBe("json_schema");
    const sentSchema = (
      extractionResponseFormat?.type === "json_schema" ? extractionResponseFormat.schema : undefined
    ) as { properties?: Record<string, Record<string, unknown>> } | undefined;
    expect(sentSchema?.properties?.link?.description).toBe("Primary link");
    expect(sentSchema?.properties?.pair?.description).toBe("Label and URL pair");
    expect(result.data).toStrictEqual({
      link: "https://example.com",
      pair: ["Docs", "https://docs.stagehand.dev"],
    });
  });

  it("accepts full URLs on URL fields defaulting to null while keeping null defaults and ID injection", async () => {
    const runExtract = async (
      schema: Parameters<typeof extractService.extract>[0]["params"]["schema"],
      structuredContent: Extract<
        LLMGenerateResult,
        { outputFormat: "json_schema" }
      >["structuredContent"],
    ) => {
      const clientLLMGenerate = vi.fn(
        async (params: LLMGenerateParams): Promise<LLMGenerateResult> =>
          structuredResult(
            params.responseFormat?.type === "json_schema" &&
              params.responseFormat.name === "Extraction"
              ? structuredContent
              : { progress: "Extracted", completed: true },
          ),
      );

      return await extractService.extract({
        params: {
          pageId: "page-1",
          instruction: "Extract nullable link",
          schema,
        },
        page: {
          captureSnapshot: async () => ({
            combinedTree: "[0-18] link: Docs",
            combinedXpathMap: {},
            combinedUrlMap: { "0-18": "https://docs.stagehand.dev" },
          }),
          screenshot: async () => new Uint8Array(),
        },
        model: { source: "client" },
        clientLLMGenerate,
        logger: testLogger(),
      });
    };

    const schemas = [
      z.json().parse(z.toJSONSchema(z.object({ link: z.url().nullable().default(null) }))),
      z.json().parse({
        type: "object",
        properties: {
          link: {
            anyOf: [{ type: "string", format: "uri" }, { type: "null" }],
            default: null,
          },
        },
      }),
      z.json().parse({
        type: "object",
        properties: {
          link: {
            type: ["string", "null"],
            format: "uri",
            default: null,
          },
        },
      }),
    ];

    for (const schema of schemas) {
      expect((await runExtract(schema, { link: "https://example.com/full" })).data).toStrictEqual({
        link: "https://example.com/full",
      });
      expect((await runExtract(schema, { link: "0-18" })).data).toStrictEqual({
        link: "https://docs.stagehand.dev",
      });
      expect((await runExtract(schema, {})).data).toStrictEqual({ link: null });
      expect((await runExtract(schema, { link: null })).data).toStrictEqual({ link: null });
      await expect(runExtract(schema, { link: "not-a-url" })).rejects.toThrow();
    }
  });

  it("preserves refinements and checks on rebuilt tuples and sibling schemas when transformSchema is called directly", () => {
    const [transformedTuple] = transformSchema(
      z.tuple([z.string(), z.url()]).refine(([label]) => label.startsWith("ok")),
      [],
    );
    expect(transformedTuple.safeParse(["bad", "0-18"]).success).toBe(false);
    expect(transformedTuple.safeParse(["ok-item", "0-18"]).success).toBe(true);

    const [transformedObject] = transformSchema(
      z.object({ label: z.string(), link: z.url() }).refine((v) => v.label === "ok"),
      [],
    );
    expect(transformedObject.safeParse({ label: "bad", link: "0-18" }).success).toBe(false);
    expect(transformedObject.safeParse({ label: "ok", link: "0-18" }).success).toBe(true);

    const [transformedArray] = transformSchema(
      z
        .array(z.url())
        .min(2)
        .refine((items) => items.length % 2 === 0),
      [],
    );
    expect(transformedArray.safeParse(["0-18"]).success).toBe(false);
    expect(transformedArray.safeParse(["0-18", "0-19", "0-20"]).success).toBe(false);
    expect(transformedArray.safeParse(["0-18", "0-19"]).success).toBe(true);

    const [transformedUnion] = transformSchema(
      z.union([z.url(), z.number()]).refine((v) => v !== 0),
      [],
    );
    expect(transformedUnion.safeParse(0).success).toBe(false);
    expect(transformedUnion.safeParse("0-18").success).toBe(true);

    const [transformedIntersection] = transformSchema(
      z
        .intersection(z.object({ link: z.url() }), z.object({ count: z.number() }))
        .refine((v) => v.count > 0),
      [],
    );
    expect(transformedIntersection.safeParse({ link: "0-18", count: 0 }).success).toBe(false);
    expect(transformedIntersection.safeParse({ link: "0-18", count: 1 }).success).toBe(true);

    const [transformedOptional] = transformSchema(
      z
        .url()
        .optional()
        .refine((v) => v !== "0-99"),
      [],
    );
    expect(transformedOptional.safeParse("0-99").success).toBe(false);
    expect(transformedOptional.safeParse("0-18").success).toBe(true);

    const [transformedNullable] = transformSchema(
      z
        .url()
        .nullable()
        .refine((v) => v !== "0-99"),
      [],
    );
    expect(transformedNullable.safeParse("0-99").success).toBe(false);
    expect(transformedNullable.safeParse("0-18").success).toBe(true);

    const [transformedDefault] = transformSchema(
      z
        .url()
        .default("https://example.com")
        .refine((v) => v !== "0-99"),
      [],
    );
    expect(transformedDefault.safeParse("0-99").success).toBe(false);
    expect(transformedDefault.safeParse("0-18").success).toBe(true);

    const [transformedPipe] = transformSchema(
      z
        .string()
        .pipe(z.url())
        .refine((v) => v !== "0-99"),
      [],
    );
    expect(transformedPipe.safeParse("0-99").success).toBe(false);
    expect(transformedPipe.safeParse("0-18").success).toBe(true);
  });

  it("keeps function defaults lazy during transformSchema and idempotent when parsed twice", () => {
    let calls = 0;
    const schema = z.object({
      link: z.url().default(() => `https://example.com/${++calls}`),
    });

    const [transformed, urlPaths] = transformSchema(schema, []);
    expect(urlPaths).toStrictEqual([{ segments: ["link"] }]);
    expect(calls).toBe(0);

    const first = transformed.parse({});
    expect(first).toStrictEqual({ link: "https://example.com/1" });
    expect(calls).toBe(1);

    const second = transformed.parse(first);
    expect(second).toStrictEqual({ link: "https://example.com/1" });
    expect(calls).toBe(1);

    const next = transformed.parse({});
    expect(next).toStrictEqual({ link: "https://example.com/2" });
    expect(transformed.parse(next)).toStrictEqual({ link: "https://example.com/2" });
    expect(calls).toBe(2);

    const withId = transformed.parse({ link: "0-18" }) as Record<string, unknown>;
    for (const { segments } of urlPaths) {
      injectUrls(withId, segments, { "0-18": "https://docs.stagehand.dev" });
    }
    expect(withId).toStrictEqual({ link: "https://docs.stagehand.dev" });
  });

  it("captures and forwards a screenshot through a client-provided LLM", async () => {
    const withCache = vi.spyOn(cacheService, "withCache");
    const captureSnapshot = vi.fn(async () => ({
      combinedTree: "[0-1] heading",
      combinedXpathMap: {},
      combinedUrlMap: {},
    }));
    const screenshot = vi.fn(
      async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const clientLLMGenerate = vi.fn(async (params: LLMGenerateParams): Promise<LLMGenerateResult> =>
      structuredResult(
        params.responseFormat?.type === "json_schema" && params.responseFormat.name === "Extraction"
          ? { heading: "Screenshot heading" }
          : { progress: "The heading was extracted", completed: true },
      ),
    );

    try {
      await extractService.extract({
        params: {
          pageId: "page-1",
          instruction: "Extract the screenshot heading",
          schema: z.json().parse(z.toJSONSchema(z.object({ heading: z.string() }))),
          options: { screenshot: true },
        },
        page: { captureSnapshot, screenshot },
        model: { source: "client" },
        clientLLMGenerate,
        logger: testLogger(),
      });

      expect(withCache).not.toHaveBeenCalled();
      expect(screenshot).toHaveBeenCalledWith(
        { fullPage: false, type: "png" },
        expect.any(Progress),
      );
      expect(clientLLMGenerate.mock.calls[0]?.[0].messages).toEqual([
        {
          role: "user",
          content: [
            expect.objectContaining({ type: "text" }),
            {
              type: "image",
              data: "iVBORw0KGgo=",
              mimeType: "image/png",
            },
          ],
        },
      ]);
    } finally {
      withCache.mockRestore();
    }
  });

  it("returns the standard data and metadata result shape", async () => {
    const generate = vi.fn(async (params: LLMGenerateParams): Promise<LLMGenerateResult> => {
      const name = params.responseFormat?.type === "json_schema" && params.responseFormat.name;
      if (name === "Extraction") {
        return {
          role: "assistant",
          content: { type: "text", text: "structured extraction" },
          outputFormat: "json_schema",
          structuredContent: { count: 1 },
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            totalTokens: 2,
            reasoningTokens: 2,
            cachedInputTokens: 3,
          },
        };
      }
      return {
        role: "assistant",
        content: { type: "text", text: "metadata" },
        outputFormat: "json_schema",
        structuredContent: { progress: "Extracted the count", completed: true },
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          reasoningTokens: 5,
          cachedInputTokens: 7,
        },
      };
    });

    const result = await extractService.extract({
      params: {
        pageId: "page-1",
        instruction: "Extract the count",
        schema: z.json().parse(z.toJSONSchema(z.object({ count: z.number() }))),
      },
      page: {
        captureSnapshot: async () => ({
          combinedTree: "[0-1] text: 1",
          combinedXpathMap: {},
          combinedUrlMap: {},
        }),
        screenshot: async () => new Uint8Array(),
      },
      model: { source: "client" },
      clientLLMGenerate: generate,
      logger: new StagehandLogger({ tracer: trace.getTracer("extract-service-test") }, () => {}),
    });

    expect(result).toStrictEqual({
      data: { count: 1 },
      metadata: {
        cache: { status: "DISABLED" },
        usage: {
          inputTokens: 2,
          outputTokens: 2,
          reasoningTokens: 7,
          cachedInputTokens: 10,
          inferenceTimeMs: expect.any(Number),
        },
      },
    });
  });

  it("zeroes usage when a cached result avoids inference", async () => {
    const frame = {
      frameId: "frame-1",
      getAccessibilityTree: vi.fn(async () => []),
    };
    const page = {
      captureSnapshot: vi.fn(),
      screenshot: vi.fn(),
      url: () => "https://example.com",
      frames: () => [frame],
      mainFrame: () => frame,
    };
    const clientLLMGenerate = vi.fn(async (): Promise<LLMGenerateResult> => structuredResult({}));
    const get = vi.fn().mockResolvedValue({
      hit: true,
      cacheKey: "key",
      value: { count: 1 },
    });
    const set = vi.fn();

    const result = await extractService.extract({
      params: {
        pageId: "page-1",
        instruction: "Extract the count",
        schema: z.json().parse(z.toJSONSchema(z.object({ count: z.number() }))),
      },
      page,
      model: { source: "client" },
      clientLLMGenerate,
      logger: testLogger(),
      cache: {
        sessionId: "session-1",
        client: { get, set } as unknown as CacheClient,
        defaultCaching: true,
      },
    });

    expect(result).toStrictEqual({
      data: { count: 1 },
      metadata: {
        cache: { status: "HIT" },
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cachedInputTokens: 0,
          inferenceTimeMs: 0,
        },
      },
    });
    expect(page.captureSnapshot).not.toHaveBeenCalled();
    expect(clientLLMGenerate).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "focus locator",
      options: { cache: true, locator: { selector: "main", nth: 1 } },
      expectedSnapshotOptions: {
        focusLocator: { selector: "main", nth: 1 },
        ignoreLocators: undefined,
      },
    },
    {
      name: "ignore locator",
      options: { cache: true, ignoreLocators: [{ selector: "nav", nth: 2 }] },
      expectedSnapshotOptions: {
        focusLocator: undefined,
        ignoreLocators: [{ selector: "nav", nth: 2 }],
      },
    },
  ])(
    "bypasses cache reads and writes for locator-scoped extraction with $name",
    async ({ options, expectedSnapshotOptions }) => {
      const frame = {
        frameId: "frame-1",
        getAccessibilityTree: vi.fn(async () => []),
      };
      const page = {
        captureSnapshot: vi.fn(async () => ({
          combinedTree: "[0-1] text: 1",
          combinedXpathMap: {},
          combinedUrlMap: {},
        })),
        screenshot: vi.fn(),
        url: () => "https://example.com",
        frames: () => [frame],
        mainFrame: () => frame,
      };
      const get = vi.fn();
      const set = vi.fn();
      const clientLLMGenerate = vi.fn(
        async (params: LLMGenerateParams): Promise<LLMGenerateResult> => {
          const name = params.responseFormat?.type === "json_schema" && params.responseFormat.name;
          return structuredResult(
            name === "Extraction"
              ? { count: 1 }
              : { progress: "Extracted the count", completed: true },
          );
        },
      );

      const result = await extractService.extract({
        params: {
          pageId: "page-1",
          instruction: "Extract the count",
          schema: z.json().parse(z.toJSONSchema(z.object({ count: z.number() }))),
          options,
        },
        page,
        model: { source: "client" },
        clientLLMGenerate,
        logger: testLogger(),
        cache: {
          sessionId: "session-1",
          client: { get, set } as unknown as CacheClient,
          defaultCaching: true,
        },
      });

      expect(result.data).toStrictEqual({ count: 1 });
      expect(result.metadata.cache).toStrictEqual({ status: "DISABLED" });
      expect(page.captureSnapshot).toHaveBeenCalledWith(
        expectedSnapshotOptions,
        expect.any(Progress),
      );
      expect(clientLLMGenerate).toHaveBeenCalledTimes(2);
      expect(get).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
      expect(frame.getAccessibilityTree).not.toHaveBeenCalled();
    },
  );
});

function structuredResult(
  structuredContent: Extract<
    LLMGenerateResult,
    { outputFormat: "json_schema" }
  >["structuredContent"],
): LLMGenerateResult {
  return {
    role: "assistant",
    content: { type: "text", text: JSON.stringify(structuredContent) },
    outputFormat: "json_schema",
    structuredContent,
  };
}

function testLogger(): StagehandLogger {
  return new StagehandLogger({ tracer: trace.getTracer("extract-service-test") }, () => {});
}
