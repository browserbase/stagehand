import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { Output, generateText, type LanguageModelUsage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAiSdkLanguageModel, generateWithAiSdk } from "../llm/aiSdkClient.js";
import * as llmService from "../services/llmService.js";

vi.mock("ai", () => ({
  generateText: vi.fn(),
  jsonSchema: vi.fn((schema: unknown) => schema),
  Output: {
    object: vi.fn((options: unknown) => options),
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
});

// The usage shape AI SDK 7 returns from generateText: cache and reasoning
// counts live only in the nested detail objects.
function aiSdkUsage(counts: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  reasoningTokens?: number;
}): LanguageModelUsage {
  return {
    inputTokens: counts.inputTokens,
    inputTokenDetails: {
      noCacheTokens: counts.inputTokens - (counts.cacheReadTokens ?? 0),
      cacheReadTokens: counts.cacheReadTokens,
      cacheWriteTokens: undefined,
    },
    outputTokens: counts.outputTokens,
    outputTokenDetails: {
      textTokens: counts.outputTokens - (counts.reasoningTokens ?? 0),
      reasoningTokens: counts.reasoningTokens,
    },
    totalTokens: counts.inputTokens + counts.outputTokens,
  };
}

describe("AI SDK language models", () => {
  it.each([
    {
      name: "OpenAI",
      modelName: "openai/gpt-5.4-mini" as const,
      modelId: "gpt-5.4-mini",
      provider: "openai.responses",
    },
    {
      name: "Anthropic",
      modelName: "anthropic/claude-sonnet-4-6" as const,
      modelId: "claude-sonnet-4-6",
      provider: "anthropic.messages",
    },
    {
      name: "Google",
      modelName: "google/gemini-3-flash-preview" as const,
      modelId: "gemini-3-flash-preview",
      provider: "google.generative-ai",
    },
    {
      name: "Groq",
      modelName: "groq/openai/gpt-oss-120b" as const,
      modelId: "openai/gpt-oss-120b",
      provider: "groq.chat",
    },
    {
      name: "Cerebras",
      modelName: "cerebras/gpt-oss-120b" as const,
      modelId: "gpt-oss-120b",
      provider: "cerebras.chat",
    },
  ])("creates a direct $name model from its validated configuration", (testCase) => {
    const model = createAiSdkLanguageModel({
      modelName: testCase.modelName,
      apiKey: "provider-secret",
      headers: { "x-tenant-id": "tenant-123" },
    });

    expect(model).toMatchObject({
      provider: testCase.provider,
      modelId: testCase.modelId,
    });
  });

  it.each([
    ["openai/future-model-v1", "openai.responses"],
    ["anthropic/future-model-v1", "anthropic.messages"],
    ["google/future-model-v1", "google.generative-ai"],
    ["groq/vendor/future-model-v1", "groq.chat"],
    ["cerebras/future-model-v1", "cerebras.chat"],
  ] as const)("passes the unknown ID in %s to its provider", (modelName, provider) => {
    const model = createAiSdkLanguageModel({ modelName, apiKey: "provider-secret" });
    expect(model).toMatchObject({
      provider,
      modelId: modelName.slice(modelName.indexOf("/") + 1),
    });
  });

  it("uses Chat Completions for OpenAI requests with stop sequences", () => {
    const model = createAiSdkLanguageModel(
      {
        modelName: "openai/gpt-5.4-mini",
        apiKey: "provider-secret",
      },
      { stopSequences: ["STOP"] },
    );

    expect(model).toMatchObject({
      provider: "openai.chat",
      modelId: "gpt-5.4-mini",
    });
  });

  it("routes a configured provider model through the AI SDK client", async () => {
    vi.mocked(generateText).mockResolvedValue({
      text: "Four",
      output: undefined,
      finishReason: "stop",
      usage: aiSdkUsage({ inputTokens: 12, outputTokens: 3 }),
    } as never);

    await llmService.generate(
      {
        modelName: "openai/future-model-v1",
        apiKey: "provider-secret",
      },
      {
        messages: [{ role: "user", content: { type: "text", text: "What is 2 + 2?" } }],
      },
      vi.fn(),
    );

    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        model: expect.objectContaining({
          provider: "openai.responses",
          modelId: "future-model-v1",
        }),
      }),
    );
  });

  it("preserves provider errors for unknown models", async () => {
    const error = new Error("The model is unavailable to this account");
    vi.mocked(generateText).mockRejectedValue(error);

    await expect(
      llmService.generate(
        { modelName: "openai/future-model-v1", apiKey: "provider-secret" },
        { messages: [{ role: "user", content: { type: "text", text: "Hello" } }] },
        vi.fn(),
      ),
    ).rejects.toBe(error);
  });

  it("routes OpenAI stop sequences through Chat Completions", async () => {
    vi.mocked(generateText).mockResolvedValue({
      text: "Done",
      output: undefined,
      finishReason: "stop",
      usage: aiSdkUsage({ inputTokens: 3, outputTokens: 1 }),
    } as never);

    await llmService.generate(
      {
        modelName: "openai/gpt-5.4-mini",
        apiKey: "provider-secret",
      },
      {
        messages: [{ role: "user", content: { type: "text", text: "Stop before END" } }],
        stopSequences: ["END"],
      },
      vi.fn(),
    );

    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        model: expect.objectContaining({ provider: "openai.chat" }),
        stopSequences: ["END"],
      }),
    );
  });
});

describe("generateWithAiSdk", () => {
  it("converts a text AI SDK result into the Stagehand LLM result schema", async () => {
    vi.mocked(generateText).mockResolvedValue({
      text: "Four",
      output: undefined,
      finishReason: "stop",
      usage: aiSdkUsage({ inputTokens: 12, outputTokens: 3 }),
    } as never);

    await expect(
      generateWithAiSdk({} as never, {
        systemPrompt: "Answer concisely.",
        messages: [{ role: "user", content: { type: "text", text: "What is 2 + 2?" } }],
      }),
    ).resolves.toEqual({
      role: "assistant",
      content: { type: "text", text: "Four" },
      stopReason: "stop",
      usage: {
        inputTokens: 12,
        outputTokens: 3,
        totalTokens: 15,
      },
      outputFormat: "text",
    });

    expect(generateText).toHaveBeenCalledWith({
      model: {},
      instructions: "Answer concisely.",
      messages: [{ role: "user", content: [{ type: "text", text: "What is 2 + 2?" }] }],
      temperature: undefined,
      stopSequences: undefined,
      tools: undefined,
      toolChoice: undefined,
    });
  });

  it("forwards tools and tool choice", async () => {
    vi.mocked(generateText).mockResolvedValue({
      text: "",
      output: undefined,
      finishReason: "tool-calls",
      toolCalls: [
        {
          toolCallId: "call-1",
          toolName: "get_weather",
          input: { city: "Zurich" },
        },
      ],
      usage: aiSdkUsage({ inputTokens: 12, outputTokens: 3 }),
    } as never);

    const result = await generateWithAiSdk({} as never, {
      messages: [{ role: "user", content: { type: "text", text: "Check the weather" } }],
      tools: [
        {
          name: "get_weather",
          description: "Gets the weather",
          inputSchema: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
        },
      ],
      toolChoice: { mode: "required" },
    });

    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: {
          get_weather: expect.objectContaining({
            description: "Gets the weather",
          }),
        },
        toolChoice: "required",
      }),
    );
    expect(result.content).toEqual([
      { type: "text", text: "" },
      {
        type: "tool_use",
        id: "call-1",
        name: "get_weather",
        input: { city: "Zurich" },
      },
    ]);
  });

  it("converts protocol image blocks into AI SDK image parts", async () => {
    vi.mocked(generateText).mockResolvedValue({
      text: "Screenshot heading",
      output: undefined,
      finishReason: "stop",
      usage: aiSdkUsage({ inputTokens: 12, outputTokens: 3 }),
    } as never);

    await generateWithAiSdk({} as never, {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Extract the heading" },
            {
              type: "image",
              data: "iVBORw0KGgo=",
              mimeType: "image/png",
            },
          ],
        },
      ],
    });

    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Extract the heading" },
              {
                type: "image",
                image: "iVBORw0KGgo=",
                mediaType: "image/png",
              },
            ],
          },
        ],
      }),
    );
  });

  it("validates structured output against the requested JSON schema", async () => {
    vi.mocked(generateText).mockResolvedValue({
      text: "",
      output: { answer: "Four" },
      finishReason: "stop",
      usage: aiSdkUsage({ inputTokens: 12, outputTokens: 3 }),
    } as never);

    await expect(
      generateWithAiSdk({} as never, {
        messages: [{ role: "user", content: { type: "text", text: "What is 2 + 2?" } }],
        responseFormat: {
          type: "json_schema",
          name: "answer",
          schema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
          },
        },
      }),
    ).resolves.toMatchObject({
      outputFormat: "json_schema",
      structuredContent: { answer: "Four" },
    });

    expect(Output.object).toHaveBeenCalledOnce();
  });

  it("rejects structured output that does not match the requested JSON schema", async () => {
    vi.mocked(generateText).mockResolvedValue({
      text: "",
      output: { answer: 4 },
      finishReason: "stop",
      usage: aiSdkUsage({ inputTokens: 12, outputTokens: 3 }),
    } as never);

    await expect(
      generateWithAiSdk({} as never, {
        messages: [{ role: "user", content: { type: "text", text: "What is 2 + 2?" } }],
        responseFormat: {
          type: "json_schema",
          name: "answer",
          schema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
          },
        },
      }),
    ).rejects.toThrow();
  });

  it("reports reasoning and cached input tokens from a real AI SDK 7 result", async () => {
    const ai = await vi.importActual<typeof import("ai")>("ai");
    vi.mocked(generateText).mockImplementation(ai.generateText);
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: "text", text: "Four" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1000, noCache: 200, cacheRead: 800, cacheWrite: 0 },
          outputTokens: { total: 300, text: 50, reasoning: 250 },
        },
        warnings: [],
      }),
    });

    const result = await generateWithAiSdk(model, {
      messages: [{ role: "user", content: { type: "text", text: "What is 2 + 2?" } }],
    });

    expect(result.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 300,
      totalTokens: 1300,
      reasoningTokens: 250,
      cachedInputTokens: 800,
    });
  });

  it("maps zero reasoning and cached input token counts instead of dropping them", async () => {
    vi.mocked(generateText).mockResolvedValue({
      text: "Four",
      output: undefined,
      finishReason: "stop",
      usage: aiSdkUsage({
        inputTokens: 12,
        outputTokens: 3,
        cacheReadTokens: 0,
        reasoningTokens: 0,
      }),
    } as never);

    const result = await generateWithAiSdk({} as never, {
      messages: [{ role: "user", content: { type: "text", text: "What is 2 + 2?" } }],
    });

    expect(result.usage).toEqual({
      inputTokens: 12,
      outputTokens: 3,
      totalTokens: 15,
      reasoningTokens: 0,
      cachedInputTokens: 0,
    });
  });

  it.each([
    ["missing", {}],
    ["undefined", { inputTokenDetails: undefined, outputTokenDetails: undefined }],
    ["null", { inputTokenDetails: null, outputTokenDetails: null }],
    [
      "holding null counts",
      {
        inputTokenDetails: { noCacheTokens: null, cacheReadTokens: null, cacheWriteTokens: null },
        outputTokenDetails: { textTokens: null, reasoningTokens: null },
      },
    ],
  ])(
    "omits reasoning and cached input tokens when the detail objects are %s",
    async (_, details) => {
      vi.mocked(generateText).mockResolvedValue({
        text: "Four",
        output: undefined,
        finishReason: "stop",
        usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15, ...details },
      } as never);

      const result = await generateWithAiSdk({} as never, {
        messages: [{ role: "user", content: { type: "text", text: "What is 2 + 2?" } }],
      });

      expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 3, totalTokens: 15 });
    },
  );

  it.each([
    {
      name: "OpenAI Chat Completions",
      model: (fetch: typeof globalThis.fetch) =>
        createOpenAI({ apiKey: "k", fetch }).chat("gpt-5.4-mini"),
      body: {
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1700000000,
        model: "gpt-5.4-mini",
        choices: [
          { index: 0, message: { role: "assistant", content: "Four" }, finish_reason: "stop" },
        ],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 300,
          total_tokens: 1300,
          prompt_tokens_details: { cached_tokens: 800 },
          completion_tokens_details: { reasoning_tokens: 250 },
        },
      },
      expected: {
        inputTokens: 1000,
        outputTokens: 300,
        reasoningTokens: 250,
        cachedInputTokens: 800,
      },
    },
    {
      name: "Anthropic",
      model: (fetch: typeof globalThis.fetch) =>
        createAnthropic({ apiKey: "k", fetch })("claude-sonnet-4-6"),
      body: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "Four" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: {
          input_tokens: 150,
          output_tokens: 300,
          cache_read_input_tokens: 800,
          cache_creation_input_tokens: 50,
        },
      },
      // Anthropic reports no reasoning count; its input total includes cache reads and writes.
      expected: { inputTokens: 1000, outputTokens: 300, cachedInputTokens: 800 },
    },
    {
      name: "Google",
      model: (fetch: typeof globalThis.fetch) =>
        createGoogleGenerativeAI({ apiKey: "k", fetch })("gemini-3-flash-preview"),
      body: {
        candidates: [
          { content: { role: "model", parts: [{ text: "Four" }] }, finishReason: "STOP" },
        ],
        usageMetadata: {
          promptTokenCount: 1000,
          candidatesTokenCount: 50,
          thoughtsTokenCount: 250,
          cachedContentTokenCount: 800,
          totalTokenCount: 1300,
        },
      },
      expected: {
        inputTokens: 1000,
        outputTokens: 300,
        reasoningTokens: 250,
        cachedInputTokens: 800,
      },
    },
  ])("maps $name provider usage through the real AI SDK", async ({ model, body, expected }) => {
    const ai = await vi.importActual<typeof import("ai")>("ai");
    vi.mocked(generateText).mockImplementation(ai.generateText);
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await generateWithAiSdk(model(fetch), {
      messages: [{ role: "user", content: { type: "text", text: "What is 2 + 2?" } }],
    });

    expect(fetch).toHaveBeenCalledOnce();
    expect(result.usage).toEqual({ ...expected, totalTokens: 1300 });
  });

  it("propagates AI SDK errors without wrapping them", async () => {
    const error = new Error("provider unavailable");
    vi.mocked(generateText).mockRejectedValue(error);

    await expect(
      generateWithAiSdk({} as never, {
        messages: [{ role: "user", content: { type: "text", text: "Hello" } }],
      }),
    ).rejects.toBe(error);
  });
});
