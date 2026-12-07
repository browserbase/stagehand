import { FACADE_AGENT_INSTRUCTIONS } from "@browserbasehq/stagehand-integrations/facade";
import { defineAgent, tempFs } from "@grok/agent-sdk";

const model = process.env.GROK_BUILD_STAGEHAND_MODEL?.trim();

export default defineAgent({
  name: "Stagehand",
  model: model || {
    id: "grok-4.7",
    params: [
      { id: "reasoning_effort", value: "high" },
      { id: "fast", value: "true" },
    ],
  },
  instructions: FACADE_AGENT_INSTRUCTIONS,
  tools: [],
  fs: () => tempFs(),
});
