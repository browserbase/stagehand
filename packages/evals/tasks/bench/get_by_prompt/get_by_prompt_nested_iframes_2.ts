import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_nested_iframes_2" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/nested-iframes-2/");

    const runs = await runPrompts([
      () =>
        page
          .locator('iframe[src="iframe2.html"]')
          .locator('iframe[src="inner2.html"]')
          .getByPrompt("the button")
          .click(),
    ]);
    const acted = runs.length === 1 && runs.every((run) => run.outcome === "acted");

    return {
      _success:
        acted &&
        (
          await page
            .locator('iframe[src="iframe2.html"] >> iframe[src="inner2.html"] >> #msg')
            .textContent()
        )
          ?.toLowerCase()
          .trim() === "clicked the button in the second inner iframe",
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
