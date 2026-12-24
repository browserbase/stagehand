import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_checkboxes_click" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/checkboxes/");

    const run = await runPrompt(() => page.getByPrompt("the baseball option").click());

    const checked = 'input[type="checkbox"][name="sports"]:checked';
    return {
      _success:
        run.outcome === "acted" &&
        (await page.locator(`${checked}[value="baseball"]`).count()) === 1 &&
        (await page.locator(checked).count()) === 1,
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
