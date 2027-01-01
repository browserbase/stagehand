import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_shadow_dom" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/shadow-dom/");

    const runs = await runPrompts([() => page.getByPrompt("the button").click()]);
    const acted = runs.length === 1 && runs.every((run) => run.outcome === "acted");

    return {
      _success: acted && (await page.getByText("button successfully clicked").isVisible()),
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
