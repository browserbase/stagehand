import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_large_table_no_match" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/large-table/");

    const run = await runPrompt(() =>
      page.getByPrompt("the Refund button for order ORD-1100").click(),
    );

    return {
      _success:
        run.outcome === "no_match" && (await page.evaluate(() => document.title)) === "Orders",
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
