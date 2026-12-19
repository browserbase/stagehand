import { describe, expect, it } from "vitest";
import { generateText, type ModelMessage } from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { sanitizeMessagesForResubmission } from "../../lib/v3/agent/utils/handleDoneToolCall.js";

// A minimal mock model. STG-2335: the forced "done" finalization re-submits the
// run history, and ai@5 rejected a tool-result whose output value contained an
// `undefined` field ("messages must be a ModelMessage[]"). ai@7 accepts it, but
// the sanitizer still strips `undefined` so the history stays plain JSON.
const mockModel = {
  specificationVersion: "v4",
  provider: "mock",
  modelId: "mock",
  supportedUrls: {},
  async doGenerate() {
    return {
      finishReason: { unified: "stop" as const, raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      content: [{ type: "text" as const, text: "ok" }],
      warnings: [] as [],
    };
  },
} as unknown as LanguageModelV4;

const malformedHistory = [
  { role: "user", content: "do the task" },
  {
    role: "assistant",
    content: [
      {
        type: "reasoning",
        text: "",
        providerOptions: { openai: { itemId: "rs_1" } },
      },
      {
        type: "tool-call",
        toolCallId: "c1",
        toolName: "captureField",
        input: {},
      },
    ],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "c1",
        toolName: "captureField",
        output: {
          type: "json",
          value: { success: true, value: "permit", matchedExpected: undefined },
        },
      },
    ],
  },
] as unknown as ModelMessage[];

describe("v3 agent finalization: tool-result re-submission (STG-2335)", () => {
  it("re-submission succeeds once undefined values are stripped", async () => {
    const result = await generateText({
      model: mockModel,
      messages: sanitizeMessagesForResubmission(malformedHistory),
    });
    expect(result.text).toBe("ok");
  });

  it("drops undefined fields but preserves all real content", () => {
    const cleaned = sanitizeMessagesForResubmission(malformedHistory);

    expect(cleaned).toHaveLength(3);
    expect(cleaned[0]).toEqual({ role: "user", content: "do the task" });

    // reasoning + tool-call survive on the assistant message.
    const assistant = cleaned[1].content as Array<{ type: string }>;
    expect(assistant.map((p) => p.type)).toEqual(["reasoning", "tool-call"]);

    // tool-result value keeps real fields, drops the undefined one.
    const toolResult = (
      cleaned[2].content as Array<{
        output: { value: Record<string, unknown> };
      }>
    )[0];
    expect(toolResult.output.value).toEqual({ success: true, value: "permit" });
    expect("matchedExpected" in toolResult.output.value).toBe(false);
  });

  it("leaves class instances (URL, typed arrays) untouched", () => {
    const url = new URL("https://example.com");
    const bytes = new Uint8Array([1, 2, 3]);
    const messages = [
      {
        role: "user",
        content: [
          { type: "file", data: url, mediaType: "text/plain" },
          { type: "file", data: bytes, mediaType: "application/octet-stream" },
        ],
      },
    ] as unknown as ModelMessage[];

    const cleaned = sanitizeMessagesForResubmission(messages);
    const parts = cleaned[0].content as Array<{ data: unknown }>;
    expect(parts[0].data).toBeInstanceOf(URL);
    expect(parts[1].data).toBeInstanceOf(Uint8Array);
  });
});
