import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_oversized_page_select_delivery" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/oversized-page/");

    const run = await runPrompt(() =>
      page.getByPrompt("the delivery speed dropdown").selectOption("Express"),
    );

    return {
      _success:
        run.outcome === "acted" &&
        (await page.evaluate(() => document.title)) === "delivery-express",
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
