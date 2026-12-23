import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_namespace_xpath" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/namespaced-xpath/");

    const runs = await runPrompts([() => page.getByPrompt("the 'type here' form").fill("nunya")]);
    const acted = runs.length === 1 && runs.every((run) => run.outcome === "acted");

    return {
      _success: acted && (await page.locator("#ns-text").inputValue()) === "nunya",
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
