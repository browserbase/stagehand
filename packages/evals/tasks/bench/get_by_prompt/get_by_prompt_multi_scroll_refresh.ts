import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_multi_scroll_refresh" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/multi-scroll/");

    const run = await runPrompt(() =>
      page.getByPrompt("the Refresh button for the deploy logs").click(),
    );

    return {
      _success:
        run.outcome === "acted" && (await page.evaluate(() => document.title)) === "refresh-deploy",
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
