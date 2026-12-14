import { fail } from "../errors.js";
import { functionsRequest, resolveFunctionsApiConfig } from "./shared.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface FunctionMutationOptions {
  apiKey?: string;
  baseUrl?: string;
  action: "delete" | "recover";
  functionId: string;
}

function functionPath(functionId: string): string {
  if (!UUID_PATTERN.test(functionId)) {
    fail("Function ID must be a UUID.");
  }
  return `/v1/functions/${functionId}`;
}

export async function mutateFunction(options: FunctionMutationOptions): Promise<void> {
  const config = resolveFunctionsApiConfig(options);
  const path = functionPath(options.functionId);

  if (options.action === "delete") {
    await functionsRequest(config, path, { method: "DELETE" });
    console.log(JSON.stringify({ deleted: true }, null, 2));
    return;
  }

  const response = await functionsRequest(config, `${path}/recover`, {
    method: "POST",
  });
  const recoveredFunction: unknown = await response.json();
  console.log(JSON.stringify(recoveredFunction, null, 2));
}
