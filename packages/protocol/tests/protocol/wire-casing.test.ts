import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod/v4";
import { encodeWireValue, toWireJsonSchema, wireSchema } from "../../json-rpc/wire-casing.js";
import {
  StagehandNotifications,
  StagehandMethods,
  StagehandRpcRequestSchema,
} from "../../schema-registry.js";
import { STAGEHAND_PROTOCOL_VERSION } from "../../schemas.js";

const snakeCaseKey = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const snakeCaseMethodSegment = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const schemaUrl = new URL("../../stagehand.v4.json", import.meta.url);
const zeroApiUsage = {
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cachedInputTokens: 0,
  inferenceTimeMs: 0,
};
const zeroWireUsage = {
  input_tokens: 0,
  output_tokens: 0,
  reasoning_tokens: 0,
  cached_input_tokens: 0,
  inference_time_ms: 0,
};

describe("JSON-RPC wire casing", () => {
  it("preserves map IDs while casing fields inside values in both directions", () => {
    const options = {
      preserveMapKeys: ["questions", "answers"],
      opaqueKeys: ["criteria", "probabilities", "diagnostics"],
    };
    const ids = [
      "firstName",
      "first_name",
      "Billing_Save",
      "base_url",
      "criteria",
      "questions",
      "toString",
      "constructor",
      "a.b",
    ];
    const api = {
      questions: Object.fromEntries(
        ids.map((id) => [
          id,
          {
            nestedFields: { maxChoices: 2, baseURL: "https://example.com" },
            criteria: Object.fromEntries(ids.map((id) => [id, null])),
          },
        ]),
      ),
      answers: Object.fromEntries(
        ids.map((id) => [
          id,
          {
            nestedFields: { remainingMs: 10 },
            probabilities: Object.fromEntries(ids.map((id) => [id, 0.1])),
          },
        ]),
      ),
      diagnostics: { providerRequestID: "keep" },
    };
    const wire = {
      questions: Object.fromEntries(
        ids.map((id) => [
          id,
          {
            nested_fields: { max_choices: 2, base_url: "https://example.com" },
            criteria: Object.fromEntries(ids.map((id) => [id, null])),
          },
        ]),
      ),
      answers: Object.fromEntries(
        ids.map((id) => [
          id,
          {
            nested_fields: { remaining_ms: 10 },
            probabilities: Object.fromEntries(ids.map((id) => [id, 0.1])),
          },
        ]),
      ),
      diagnostics: { providerRequestID: "keep" },
    };
    expect(encodeWireValue(api, options)).toEqual(wire);
    expect(wireSchema(z.unknown(), options).parse(wire)).toEqual(api);
    expect(api.questions.firstName!.nestedFields.maxChoices).toBe(2);
  });

  it("honors transformed default containers inside preserved maps", () => {
    const options = { preserveMapKeys: ["questions"], transformKeys: ["data"] };
    const api = { questions: { firstName: { data: { maxChoices: 2 } } } };
    const wire = { questions: { firstName: { data: { max_choices: 2 } } } };
    expect(encodeWireValue(api, options)).toEqual(wire);
    expect(wireSchema(z.unknown(), options).parse(wire)).toEqual(api);
  });

  it("uses snake_case method and notification names", () => {
    for (const name of [
      ...Object.values(StagehandMethods).map((method) => method.name),
      ...Object.values(StagehandNotifications).map((notification) => notification.name),
    ]) {
      for (const segment of name.split(".")) {
        expect(segment, `${name} must use snake_case segments`).toMatch(snakeCaseMethodSegment);
      }
    }
  });

  it("uses snake_case for every declared wire property", () => {
    for (const definition of Object.values(StagehandMethods)) {
      const method = definition.name;
      expectDeclaredPropertiesToBeSnakeCase(
        toWireJsonSchema(z.toJSONSchema(definition.params)),
        `${method}.params`,
      );
      expectDeclaredPropertiesToBeSnakeCase(
        toWireJsonSchema(z.toJSONSchema(definition.result)),
        `${method}.result`,
      );
    }

    for (const notification of Object.values(StagehandNotifications)) {
      expectDeclaredPropertiesToBeSnakeCase(
        toWireJsonSchema(z.toJSONSchema(notification.params)),
        `${notification.name}.params`,
      );
    }
  });

  it("encodes camelCase API values and decodes snake_case wire values", () => {
    const schema = StagehandMethods.pageGoto.params;
    const apiValue = {
      pageId: "page_1",
      url: "https://example.com",
      options: { waitUntil: "load" as const, timeout: 5_000 },
    };
    const wireValue = {
      page_id: "page_1",
      url: "https://example.com",
      options: { wait_until: "load" as const, timeout: 5_000 },
    };

    expect(encodeWireValue(apiValue)).toStrictEqual(wireValue);
    expect(wireSchema(schema).parse(wireValue)).toStrictEqual(apiValue);
  });

  it("round-trips PDF dimensions, nested margins, and print flags", () => {
    const apiValue = {
      pageId: "page_1",
      options: {
        width: 4,
        height: 6,
        margin: { top: 0, bottom: 0.5 },
        preferCSSPageSize: true,
        tagged: false,
        outline: true,
      },
    };
    const wireValue = {
      page_id: "page_1",
      options: {
        width: 4,
        height: 6,
        margin: { top: 0, bottom: 0.5 },
        prefer_css_page_size: true,
        tagged: false,
        outline: true,
      },
    };

    expect(encodeWireValue(apiValue)).toStrictEqual(wireValue);
    expect(wireSchema(StagehandMethods.pagePDF.params).parse(wireValue)).toStrictEqual(apiValue);
  });

  it.each(["toString", "constructor", "hasOwnProperty"])(
    "does not treat inherited %s as an API acronym mapping",
    (key) => {
      const value = { [key]: "root", entries: [{ [key]: "nested" }] };

      expect(wireSchema(z.record(z.string(), z.json())).parse(value)).toStrictEqual(value);
    },
  );

  it("round-trips every declared API property name through its wire name", () => {
    const propertyNames = new Set<string>();
    for (const definition of Object.values(StagehandMethods)) {
      collectDeclaredPropertyNames(z.toJSONSchema(definition.params), propertyNames);
      collectDeclaredPropertyNames(z.toJSONSchema(definition.result), propertyNames);
    }
    for (const notification of Object.values(StagehandNotifications)) {
      collectDeclaredPropertyNames(z.toJSONSchema(notification.params), propertyNames);
    }

    for (const apiName of propertyNames) {
      const projected = asRecord(
        toWireJsonSchema({ type: "object", properties: { [apiName]: {} } }),
      );
      const [wireName] = Object.keys(asRecord(projected.properties));
      expect(wireName).toBeDefined();

      const decoded = wireSchema(z.object({ [apiName]: z.unknown() })).parse({
        [wireName!]: null,
      });
      expect(decoded, `${wireName!} must decode to ${apiName}`).toStrictEqual({
        [apiName]: null,
      });
    }
  });

  it("uses one opaque-key configuration for encoding and decoding", () => {
    const schema = z.strictObject({
      structuredContent: z.record(z.string(), z.json()),
    });
    const options = { opaqueKeys: ["structuredContent"] } as const;
    const apiValue = {
      structuredContent: { finalAnswer: "done" },
    };
    const wireValue = {
      structured_content: { finalAnswer: "done" },
    };

    expect(encodeWireValue(apiValue, options)).toStrictEqual(wireValue);
    expect(wireSchema(schema, options).parse(wireValue)).toStrictEqual(apiValue);
  });

  it("preserves opaque WebMCP schemas, inputs, outputs, and exception data", () => {
    const tools = StagehandMethods.pageWebMCPTools;
    const toolsResult = {
      tools: [
        {
          name: "search",
          description: "Search",
          inputSchema: {
            type: "object",
            properties: { searchQuery: { type: "string" } },
          },
          outputSchema: {
            type: "object",
            properties: { resultCount: { type: "number" } },
          },
          frameId: "frame-1",
        },
      ],
    };
    const toolsWireResult = {
      tools: [
        {
          name: "search",
          description: "Search",
          input_schema: {
            type: "object",
            properties: { searchQuery: { type: "string" } },
          },
          output_schema: {
            type: "object",
            properties: { resultCount: { type: "number" } },
          },
          frame_id: "frame-1",
        },
      ],
    };
    expect(encodeWireValue(toolsResult, tools.resultWire)).toStrictEqual(toolsWireResult);
    expect(wireSchema(tools.result, tools.resultWire).parse(toolsWireResult)).toStrictEqual(
      toolsResult,
    );

    const invoke = StagehandMethods.pageWebMCPInvokeTool;
    const invokeParams = {
      pageId: "page-1",
      frameId: "frame-1",
      toolName: "search",
      input: { searchQuery: "Stagehand" },
    };
    const invokeWireParams = {
      page_id: "page-1",
      frame_id: "frame-1",
      tool_name: "search",
      input: { searchQuery: "Stagehand" },
    };
    expect(encodeWireValue(invokeParams, invoke.paramsWire)).toStrictEqual(invokeWireParams);
    expect(wireSchema(invoke.params, invoke.paramsWire).parse(invokeWireParams)).toStrictEqual(
      invokeParams,
    );

    const response = StagehandMethods.pageWebMCPInvocationResult;
    const responseResult = {
      invocationId: "invocation-1",
      status: "Error" as const,
      output: { resultValue: "unchanged" },
      errorText: "Tool failed",
      exception: {
        objectId: "remote-1",
        value: { originalKey: "unchanged" },
      },
    };
    const responseWireResult = {
      invocation_id: "invocation-1",
      status: "Error" as const,
      output: { resultValue: "unchanged" },
      error_text: "Tool failed",
      exception: {
        objectId: "remote-1",
        value: { originalKey: "unchanged" },
      },
    };
    expect(encodeWireValue(responseResult, response.resultWire)).toStrictEqual(responseWireResult);
    expect(
      wireSchema(response.result, response.resultWire).parse(responseWireResult),
    ).toStrictEqual(responseResult);
  });

  it("encodes locator parity params with snake_case wire fields", () => {
    const schema = StagehandMethods.locatorSendClickEvent.params;
    const apiValue = {
      pageId: "page_1",
      selector: "button",
      nth: 0,
      options: {
        cancelable: true,
        composed: true,
      },
    };
    const wireValue = {
      page_id: "page_1",
      selector: "button",
      nth: 0,
      options: {
        cancelable: true,
        composed: true,
      },
    };

    expect(encodeWireValue(apiValue)).toStrictEqual(wireValue);
    expect(wireSchema(schema).parse(wireValue)).toStrictEqual(apiValue);
  });

  it("encodes page parity params with snake_case wire fields", () => {
    const definition = StagehandMethods.pageDragAndDrop;
    const apiValue = {
      pageId: "page_1",
      fromX: 10,
      fromY: 20,
      toX: 30,
      toY: 40,
      options: { steps: 5 },
    };
    const wireValue = {
      page_id: "page_1",
      from_x: 10,
      from_y: 20,
      to_x: 30,
      to_y: 40,
      options: { steps: 5 },
    };

    expect(encodeWireValue(apiValue)).toStrictEqual(wireValue);
    expect(wireSchema(definition.params).parse(wireValue)).toStrictEqual(apiValue);
  });

  it("encodes observe fields while preserving variable names", () => {
    const definition = StagehandMethods.stagehandObserve;
    const apiValue = {
      pageId: "page_1",
      instruction: "Find the email field",
      options: {
        ignoreLocators: [{ selector: "nav", nth: 0 }],
        variables: {
          accountEmail: {
            value: "user@example.com",
            description: "The account email",
          },
        },
      },
    };
    const wireValue = {
      page_id: "page_1",
      instruction: "Find the email field",
      options: {
        ignore_locators: [{ selector: "nav", nth: 0 }],
        variables: {
          accountEmail: {
            value: "user@example.com",
            description: "The account email",
          },
        },
      },
    };

    expect(encodeWireValue(apiValue)).toStrictEqual(wireValue);
    expect(wireSchema(definition.params).parse(wireValue)).toStrictEqual(apiValue);
  });

  it("encodes act fields while preserving variable names", () => {
    const definition = StagehandMethods.stagehandAct;
    const apiValue = {
      pageId: "page_1",
      instruction: "Fill the email field",
      options: {
        timeout: 5_000,
        variables: {
          accountEmail: {
            value: "user@example.com",
            description: "The account email",
          },
        },
      },
    };
    const wireValue = {
      page_id: "page_1",
      instruction: "Fill the email field",
      options: {
        timeout: 5_000,
        variables: {
          accountEmail: {
            value: "user@example.com",
            description: "The account email",
          },
        },
      },
    };

    expect(encodeWireValue(apiValue)).toStrictEqual(wireValue);
    expect(wireSchema(definition.params).parse(wireValue)).toStrictEqual(apiValue);
  });

  it("encodes context params and results with snake_case wire fields", () => {
    const domainPolicy = StagehandMethods.contextSetDomainPolicy;
    const domainPolicyParams = {
      policy: {
        allowedDomains: ["example.com"],
        blockedDomains: ["ads.example.com"],
      },
    };
    const domainPolicyWireParams = {
      policy: {
        allowed_domains: ["example.com"],
        blocked_domains: ["ads.example.com"],
      },
    };
    expect(encodeWireValue(domainPolicyParams)).toStrictEqual(domainPolicyWireParams);
    expect(wireSchema(domainPolicy.params).parse(domainPolicyWireParams)).toStrictEqual(
      domainPolicyParams,
    );

    const clearCookies = StagehandMethods.contextClearCookies;
    const clearCookiesParams = {
      options: { name: { source: "^session-", flags: "i" }, domain: "example.com" },
    };
    expect(wireSchema(clearCookies.params).parse(clearCookiesParams)).toStrictEqual(
      clearCookiesParams,
    );

    const clipboard = StagehandMethods.contextClipboardPaste;
    const clipboardParams = { pageId: "page_1", shortcut: "ControlOrMeta+V" as const };
    const clipboardWireParams = { page_id: "page_1", shortcut: "ControlOrMeta+V" as const };
    expect(encodeWireValue(clipboardParams)).toStrictEqual(clipboardWireParams);
    expect(wireSchema(clipboard.params).parse(clipboardWireParams)).toStrictEqual(clipboardParams);

    const cookies = StagehandMethods.contextCookies;
    const cookiesResult = [
      {
        name: "session",
        value: "abc123",
        domain: "example.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "Lax" as const,
      },
    ];
    const cookiesWireResult = [
      {
        name: "session",
        value: "abc123",
        domain: "example.com",
        path: "/",
        expires: -1,
        http_only: true,
        secure: true,
        same_site: "Lax" as const,
      },
    ];
    expect(encodeWireValue(cookiesResult)).toStrictEqual(cookiesWireResult);
    expect(wireSchema(cookies.result).parse(cookiesWireResult)).toStrictEqual(cookiesResult);
  });

  it("preserves opaque context header keys", () => {
    const definition = StagehandMethods.contextSetExtraHTTPHeaders;
    const apiValue = {
      headers: { "X-Request-ID": "request-1", doNotRenameMe: "value" },
    };

    expect(encodeWireValue(apiValue, definition.paramsWire)).toStrictEqual(apiValue);
    expect(wireSchema(definition.params, definition.paramsWire).parse(apiValue)).toStrictEqual(
      apiValue,
    );
  });

  it("preserves opaque page payload keys", () => {
    const ownKeys = { toString: "payload", constructor: "data", hasOwnProperty: true };
    const evaluation = {
      value: {
        ...ownKeys,
        camelCase: true,
        nestedValue: [{ ...ownKeys, staysCamelCase: true }],
      },
    };
    for (const method of [StagehandMethods.pageEvaluate, StagehandMethods.pageWaitForFunction]) {
      const parsed = method.result.parse(evaluation);
      const encoded = encodeWireValue(parsed, method.resultWire);
      const decoded = wireSchema(method.result, method.resultWire).parse(encoded);
      for (const result of [parsed, encoded, decoded]) {
        expect(result).toStrictEqual(evaluation);
        const { value } = result as typeof evaluation;
        for (const object of [value, ...value.nestedValue]) {
          for (const key of Object.keys(ownKeys)) expect(Object.hasOwn(object, key)).toBe(true);
        }
      }
    }

    const headers = StagehandMethods.pageSetExtraHTTPHeaders;
    const headerParams = {
      pageId: "page_1",
      headers: { "X-Request-ID": "request-1", doNotRenameMe: "value" },
    };
    const headerWireParams = {
      page_id: "page_1",
      headers: { "X-Request-ID": "request-1", doNotRenameMe: "value" },
    };
    expect(encodeWireValue(headerParams, headers.paramsWire)).toStrictEqual(headerWireParams);
    expect(wireSchema(headers.params, headers.paramsWire).parse(headerWireParams)).toStrictEqual(
      headerParams,
    );

    const snapshot = StagehandMethods.pageSnapshot;
    const snapshotResult = {
      formattedTree: "root",
      xpathMap: { frameOne: "/html/body" },
      urlMap: { frameOne: "https://example.com" },
    };
    const snapshotWireResult = {
      formatted_tree: "root",
      xpath_map: { frameOne: "/html/body" },
      url_map: { frameOne: "https://example.com" },
    };
    expect(encodeWireValue(snapshotResult, snapshot.resultWire)).toStrictEqual(snapshotWireResult);
    expect(
      wireSchema(snapshot.result, snapshot.resultWire).parse(snapshotWireResult),
    ).toStrictEqual(snapshotResult);
  });

  it("preserves arbitrary map keys while encoding nested configuration", () => {
    const definition = StagehandMethods.stagehandInit;
    const apiValue = {
      protocolVersion: STAGEHAND_PROTOCOL_VERSION,
      clientInfo: { name: "stagehand-sdk-ts", version: "4.0.0" },
      logLevel: "info" as const,
      browserbase: "client" as const,
      browser: {
        sessionId: "session_123",
        region: "eu-central-1" as const,
      },
      model: {
        modelName: "openai/gpt-5-mini",
        headers: { doNotRenameMe: "value" },
      },
      telemetry: {
        traces: {
          endpoint: "https://collector.example.com/v1/traces",
          headers: { doNotRenameMe: "value" },
        },
      },
    };

    const wireValue = {
      protocol_version: STAGEHAND_PROTOCOL_VERSION,
      client_info: { name: "stagehand-sdk-ts", version: "4.0.0" },
      log_level: "info",
      browserbase: "client",
      browser: {
        session_id: "session_123",
        region: "eu-central-1",
      },
      model: {
        model_name: "openai/gpt-5-mini",
        headers: { doNotRenameMe: "value" },
      },
      telemetry: {
        traces: {
          endpoint: "https://collector.example.com/v1/traces",
          headers: { doNotRenameMe: "value" },
        },
      },
    };

    expect(encodeWireValue(apiValue)).toStrictEqual(wireValue);
    expect(wireSchema(definition.params).parse(wireValue)).toStrictEqual(apiValue);
  });

  it("preserves Stagehand log data keys while encoding notifications", () => {
    const paramsSchema = StagehandNotifications.log.params;
    const encoded = encodeWireValue({
      level: "info",
      message: "Starting action",
      data: { doNotRenameMe: "value" },
    });

    expect(encoded).toMatchObject({
      level: "info",
      message: "Starting action",
      data: { doNotRenameMe: "value" },
    });
    expect(wireSchema(paramsSchema).parse(encoded)).toMatchObject({
      data: { doNotRenameMe: "value" },
    });
  });

  it("preserves arbitrary extraction result keys", () => {
    const definition = StagehandMethods.stagehandExtract;
    const apiValue = {
      data: { userName: "Sam" },
      metadata: {
        actionId: "action_1",
        cache: { status: "HIT" as const },
        usage: zeroApiUsage,
      },
    };
    const wireValue = {
      data: { userName: "Sam" },
      metadata: {
        action_id: "action_1",
        cache: { status: "HIT" },
        usage: zeroWireUsage,
      },
    };

    expect(encodeWireValue(apiValue, definition.resultWire)).toStrictEqual(wireValue);
    expect(wireSchema(definition.result, definition.resultWire).parse(wireValue)).toStrictEqual(
      apiValue,
    );
  });

  it("preserves JSON Schema keys in extraction requests", () => {
    const definition = StagehandMethods.stagehandExtract;
    const apiValue = {
      pageId: "page_1",
      instruction: "Extract the heading",
      schema: {
        type: "object",
        properties: { headingText: { type: "string" } },
        additionalProperties: false,
      },
    };
    const wireValue = {
      page_id: "page_1",
      instruction: "Extract the heading",
      schema: {
        type: "object",
        properties: { headingText: { type: "string" } },
        additionalProperties: false,
      },
    };

    expect(encodeWireValue(apiValue, definition.paramsWire)).toStrictEqual(wireValue);
    expect(wireSchema(definition.params, definition.paramsWire).parse(wireValue)).toStrictEqual(
      apiValue,
    );
  });

  it("preserves extraction schema keys through the JSON-RPC request envelope", () => {
    const request = StagehandRpcRequestSchema.parse({
      jsonrpc: "2.0",
      id: 1,
      method: StagehandMethods.stagehandExtract.name,
      params: {
        page_id: "page_1",
        instruction: "Extract the company name",
        schema: {
          type: "object",
          properties: { company_name: { type: "string" } },
          required: ["company_name"],
          additionalProperties: false,
        },
      },
    });

    expect(request.params).toMatchObject({
      pageId: "page_1",
      schema: {
        properties: { company_name: { type: "string" } },
        required: ["company_name"],
      },
    });
  });

  it("cases structured act and observe result data while preserving extracted JSON", () => {
    const act = StagehandMethods.stagehandAct;
    const actApiValue = {
      data: {
        success: true,
        message: "Clicked the button",
        actionDescription: "Clicked submit",
        actions: [{ selector: "#submit", description: "Submit" }],
      },
      metadata: { cache: { status: "MISS" as const }, usage: zeroApiUsage },
    };
    const actWireValue = {
      data: {
        success: true,
        message: "Clicked the button",
        action_description: "Clicked submit",
        actions: [{ selector: "#submit", description: "Submit" }],
      },
      metadata: { cache: { status: "MISS" }, usage: zeroWireUsage },
    };

    expect(encodeWireValue(actApiValue, act.resultWire)).toStrictEqual(actWireValue);
    expect(wireSchema(act.result, act.resultWire).parse(actWireValue)).toStrictEqual(actApiValue);

    const observe = StagehandMethods.stagehandObserve;
    const observeApiValue = {
      data: [
        {
          selector: "#submit",
          description: "Submit",
          method: "click",
          arguments: ["withValue"],
        },
      ],
      metadata: { actionId: "action_1", cache: { status: "DISABLED" }, usage: zeroApiUsage },
    };
    const observeWireValue = {
      data: [
        {
          selector: "#submit",
          description: "Submit",
          method: "click",
          arguments: ["withValue"],
        },
      ],
      metadata: { action_id: "action_1", cache: { status: "DISABLED" }, usage: zeroWireUsage },
    };

    expect(encodeWireValue(observeApiValue, observe.resultWire)).toStrictEqual(observeWireValue);
    expect(wireSchema(observe.result, observe.resultWire).parse(observeWireValue)).toStrictEqual(
      observeApiValue,
    );

    const extract = StagehandMethods.stagehandExtract;
    const extractWireValue = {
      data: { callerChosenKey: 1 },
      metadata: { cache: { status: "DISABLED" }, usage: zeroWireUsage },
    };
    expect(wireSchema(extract.result, extract.resultWire).parse(extractWireValue)).toStrictEqual({
      data: extractWireValue.data,
      metadata: { cache: { status: "DISABLED" }, usage: zeroApiUsage },
    });
  });

  it("round-trips result usage with snake_case wire fields", () => {
    const apiUsage = {
      inputTokens: 120,
      outputTokens: 30,
      reasoningTokens: 8,
      cachedInputTokens: 40,
      inferenceTimeMs: 275,
    };
    const wireUsage = {
      input_tokens: 120,
      output_tokens: 30,
      reasoning_tokens: 8,
      cached_input_tokens: 40,
      inference_time_ms: 275,
    };
    const cases = [
      {
        definition: StagehandMethods.stagehandAct,
        data: {
          success: true,
          message: "Clicked submit",
          actionDescription: "Click submit",
          actions: [],
        },
      },
      {
        definition: StagehandMethods.stagehandObserve,
        data: [],
      },
      {
        definition: StagehandMethods.stagehandExtract,
        data: { callerChosenKey: 1 },
      },
    ] as const;

    for (const { definition, data } of cases) {
      const apiValue = {
        data,
        metadata: { cache: { status: "DISABLED" as const }, usage: apiUsage },
      };
      const wireValue = encodeWireValue(apiValue, definition.resultWire);

      expect(wireValue).toMatchObject({ metadata: { usage: wireUsage } });
      expect(wireSchema(definition.result, definition.resultWire).parse(wireValue)).toStrictEqual(
        apiValue,
      );
    }
  });

  it("keeps every generated method and notification shape snake_case", async () => {
    const protocol = JSON.parse(await readFile(schemaUrl, "utf8")) as Record<string, unknown>;
    const properties = asRecord(protocol.properties);
    const methods = asRecord(asRecord(properties.methods).properties);
    const notifications = asRecord(asRecord(properties.notifications).properties);

    for (const [method, definition] of Object.entries(methods)) {
      const methodProperties = asRecord(asRecord(definition).properties);
      expectDeclaredPropertiesToBeSnakeCase(methodProperties.params, `${method}.params`, protocol);
      expectDeclaredPropertiesToBeSnakeCase(methodProperties.result, `${method}.result`, protocol);
    }

    for (const [method, definition] of Object.entries(notifications)) {
      const notificationProperties = asRecord(asRecord(definition).properties);
      expectDeclaredPropertiesToBeSnakeCase(
        notificationProperties.params,
        `${method}.params`,
        protocol,
      );
    }
  });

  it("keeps JSON-RPC params required and snake_case", async () => {
    const protocol = JSON.parse(await readFile(schemaUrl, "utf8")) as Record<string, unknown>;
    const jsonrpc = asRecord(asRecord(asRecord(protocol.properties).jsonrpc).properties);
    const requestSchema = resolveSchema(jsonrpc.request, protocol);
    const requestVariants = requestSchema.oneOf ?? requestSchema.anyOf;

    const requests = Array.isArray(requestVariants) ? requestVariants : [requestSchema];
    for (const variant of requests) {
      const request = resolveSchema(variant, protocol);
      expect(request.required).toContain("params");
      expectDeclaredPropertiesToBeSnakeCase(request, "jsonrpc.request", protocol);
    }

    const notification = resolveSchema(jsonrpc.notification, protocol);
    const notificationVariants = notification.oneOf ?? notification.anyOf ?? [notification];
    for (const variant of notificationVariants as unknown[]) {
      const envelope = resolveSchema(variant, protocol);
      expect(envelope.required).toContain("params");
      expectDeclaredPropertiesToBeSnakeCase(envelope, "jsonrpc.notification", protocol);
    }
  });

  it("produces the same wire names under a Turkish default locale", () => {
    // Browsers lowercase with the user's locale when no locale is given; in Turkish, "I" becomes "ı".
    const toLocaleLowerCase = String.prototype.toLocaleLowerCase;
    const spy = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (
      this: string,
      locales?: Intl.LocalesArgument,
    ) {
      return toLocaleLowerCase.call(this, locales ?? "tr-TR");
    });

    try {
      expect("I".toLocaleLowerCase()).toBe("ı");
      expect(encodeWireValue({ pages: [{ pageId: "page-1", frameId: "frame-1" }] })).toStrictEqual({
        pages: [{ page_id: "page-1", frame_id: "frame-1" }],
      });
      expect(
        toWireJsonSchema({
          type: "object",
          properties: { pageId: { type: "string" } },
          required: ["pageId"],
        }),
      ).toStrictEqual({
        type: "object",
        properties: { page_id: { type: "string" } },
        required: ["page_id"],
      });
    } finally {
      spy.mockRestore();
    }
  });
});

function expectDeclaredPropertiesToBeSnakeCase(
  schema: unknown,
  path: string,
  document: unknown = schema,
): void {
  visitSchema(schema, path, document, new Set());
}

function collectDeclaredPropertyNames(value: unknown, names: Set<string>): void {
  if (Array.isArray(value)) {
    value.forEach((entry) => collectDeclaredPropertyNames(entry, names));
    return;
  }
  const record = asRecord(value);

  for (const [name, schema] of Object.entries(asRecord(record.properties))) {
    names.add(name);
    collectDeclaredPropertyNames(schema, names);
  }
  for (const [key, entry] of Object.entries(record)) {
    if (key !== "properties") collectDeclaredPropertyNames(entry, names);
  }
}

function visitSchema(schema: unknown, path: string, document: unknown, visited: Set<object>): void {
  if (typeof schema !== "object" || schema === null || visited.has(schema)) return;
  visited.add(schema);

  const record = schema as Record<string, unknown>;
  if (typeof record.$ref === "string") {
    visitSchema(
      resolveLocalReference(document, record.$ref),
      `${path} -> ${record.$ref}`,
      document,
      visited,
    );
  }

  const properties = asRecord(record.properties);
  for (const [key, value] of Object.entries(properties)) {
    expect(isWirePropertyName(key), `${path}.${key} must use snake_case`).toBe(true);
    visitSchema(value, `${path}.${key}`, document, visited);
  }

  for (const key of ["items", "additionalProperties", "$defs", "anyOf", "oneOf", "allOf"]) {
    const value = record[key];
    if (Array.isArray(value)) {
      value.forEach((entry, index) =>
        visitSchema(entry, `${path}.${key}[${index}]`, document, visited),
      );
    } else if (key === "$defs") {
      Object.entries(asRecord(value)).forEach(([name, entry]) =>
        visitSchema(entry, `${path}.$defs.${name}`, document, visited),
      );
    } else {
      visitSchema(value, `${path}.${key}`, document, visited);
    }
  }
}

function resolveSchema(schema: unknown, document: unknown): Record<string, unknown> {
  const record = asRecord(schema);
  return typeof record.$ref === "string"
    ? asRecord(resolveLocalReference(document, record.$ref))
    : record;
}

function resolveLocalReference(document: unknown, reference: string): unknown {
  expect(reference, "generated schema references must be local").toMatch(/^#\//);

  let value = document;
  for (const encodedPart of reference.slice(2).split("/")) {
    const part = encodedPart.replaceAll("~1", "/").replaceAll("~0", "~");
    const record = asRecord(value);
    expect(Object.hasOwn(record, part), `${reference} must resolve`).toBe(true);
    value = record[part];
  }
  return value;
}

function isWirePropertyName(key: string): boolean {
  return key.startsWith("$") || key.startsWith("_") || snakeCaseKey.test(key);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
