import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_oversized_page_icon_button" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/oversized-page/");

    const run = await runPrompt(() =>
      page
        .locator('article[data-sku="SKU-0150"]')
        .getByPrompt("the specification notes button")
        .click(),
    );

    return {
      _success:
        run.outcome === "acted" && (await page.evaluate(() => document.title)) === "info-SKU-0150",
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
