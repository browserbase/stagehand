import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_oversized_page_scoped_add_to_cart" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/oversized-page/");

    const run = await runPrompt(() =>
      page.locator('article[data-sku="SKU-0425"]').getByPrompt("the Add to cart button").click(),
    );

    return {
      _success:
        run.outcome === "acted" && (await page.evaluate(() => document.title)) === "add-SKU-0425",
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
