import { test, expect } from "@playwright/test";
import { Stagehand } from "@browserbasehq/stagehand";

test("hosted agents prefer the explicit provider API key", async () => {
  const originalKey = process.env.ANTHROPIC_API_KEY;
  const stagehand = new Stagehand({
    env: "BROWSERBASE",
    apiKey: "test-browserbase-key",
    projectId: "test-project",
    modelClientOptions: { apiKey: "test-model-key" },
    disablePino: true,
  });
  Object.defineProperty(stagehand, "page", {
    value: { url: () => "about:blank" },
  });
  const sentKeys: unknown[] = [];
  type ApiClient = NonNullable<Stagehand["apiClient"]>;
  const agentExecute: ApiClient["agentExecute"] = async (config) => {
    sentKeys.push(config.options?.apiKey);
    return { success: true, message: "", actions: [], completed: true };
  };
  stagehand.apiClient = { agentExecute } as ApiClient;

  try {
    delete process.env.ANTHROPIC_API_KEY;
    const agent = stagehand.agent({
      provider: "anthropic",
      model: "claude-sonnet-4-20250514",
      instructions: "Test only.",
      options: { apiKey: "explicit-key" },
    });
    await agent.execute("Test without an environment key");

    process.env.ANTHROPIC_API_KEY = "environment-key";
    await agent.execute("Test with a competing environment key");

    expect(sentKeys).toEqual(["explicit-key", "explicit-key"]);
  } finally {
    stagehand.apiClient = undefined;
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
  }
});
