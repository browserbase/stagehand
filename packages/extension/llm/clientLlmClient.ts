import {
  createLLMGenerateResultSchema,
  LLMGenerateParamsSchema,
  LLMGenerateResultSchema,
} from "@browserbasehq/stagehand-protocol/schemas";
import type { LLMGenerateParams, LLMGenerateResult } from "@browserbasehq/stagehand-protocol/types";

export type ClientLlmRequest = (
  params: LLMGenerateParams,
  signal?: AbortSignal,
) => Promise<LLMGenerateResult>;

export async function generateWithClientLlm(
  request: ClientLlmRequest,
  input: LLMGenerateParams,
  signal?: AbortSignal,
): Promise<LLMGenerateResult> {
  const params = LLMGenerateParamsSchema.parse(input);
  const candidate: unknown = await request(params, signal);
  const validatedResult: unknown = createLLMGenerateResultSchema(params).parse(candidate);
  return LLMGenerateResultSchema.parse(validatedResult);
}
