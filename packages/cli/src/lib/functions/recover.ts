import { functionsRequest, resolveFunctionsApiConfig } from "./shared.js";

export interface RecoverFunctionOptions {
  apiKey?: string;
  baseUrl?: string;
  functionId: string;
}

export interface RecoverFunctionResponse {
  recovered: boolean;
}

export async function recoverFunction(
  options: RecoverFunctionOptions,
): Promise<RecoverFunctionResponse> {
  const config = resolveFunctionsApiConfig(options);
  const response = await functionsRequest(
    config,
    `/v1/functions/${encodeURIComponent(options.functionId)}/recover`,
    { method: "POST" },
  );
  const result = (await response.json()) as RecoverFunctionResponse;
  console.log(JSON.stringify(result, null, 2));
  return result;
}
