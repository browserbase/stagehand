import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_large_table_send_click_event" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/large-table/");

    const run = await runPrompt(() => page.getByPrompt("the Export CSV button").sendClickEvent());

    return {
      _success: run.outcome === "acted" && (await page.evaluate(() => document.title)) === "export",
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
