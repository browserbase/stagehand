import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_checkboxes" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/checkboxes/");

    const runs = await runPrompts([
      () => page.getByPrompt("the baseball option").click(),
      () => page.getByPrompt("the netball option").click(),
    ]);
    const acted = runs.length === 2 && runs.every((run) => run.outcome === "acted");

    return {
      _success:
        acted &&
        (await page
          .locator('input[type="checkbox"][name="sports"][value="baseball"]')
          .isChecked()) &&
        (await page.locator('input[type="checkbox"][name="sports"][value="netball"]').isChecked()),
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
