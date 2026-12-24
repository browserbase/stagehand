import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_custom_dropdown" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/expand-dropdown/");

    const runs = await runPrompts([
      () => page.getByPrompt("the 'Select a Country' dropdown").click(),
      () => page.getByPrompt("the Canada option").click(),
    ]);
    const acted = runs.length === 2 && runs.every((run) => run.outcome === "acted");

    return {
      _success: acted && (await page.locator("#chosenValue").innerText()).includes("Canada"),
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
