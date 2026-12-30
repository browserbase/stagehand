import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_oversized_page_fill_quantity" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/oversized-page/");

    const run = await runPrompt(() =>
      page.getByPrompt("the quantity field for Precision Torque Wrench 80").fill("3"),
    );

    return {
      _success:
        run.outcome === "acted" &&
        (await page.evaluate(() => document.body.dataset.qty)) === "SKU-0005=3",
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
