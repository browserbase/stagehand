import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_multi_scroll_no_match" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/multi-scroll/");

    const run = await runPrompt(() => page.getByPrompt("the audit logs").scrollTo(100));

    await new Promise((resolve) => setTimeout(resolve, 500));
    const untouched = await page.evaluate(() =>
      ["files", "server", "deploy", "usage"].every(
        (id) => document.getElementById(id)?.dataset.scroll === "0",
      ),
    );

    return {
      _success: run.outcome === "no_match" && untouched,
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
