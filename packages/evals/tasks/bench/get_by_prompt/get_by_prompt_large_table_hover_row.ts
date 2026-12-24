import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_large_table_hover_row" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/large-table/");

    const run = await runPrompt(() => page.getByPrompt("the row for order ORD-1200").hover());

    return {
      _success:
        run.outcome === "acted" &&
        (await page.evaluate(() => document.body.dataset.hovered)) === "ORD-1200",
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
