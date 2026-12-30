import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_multi_scroll_server_logs" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/multi-scroll/");

    const run = await runPrompt(() => page.getByPrompt("the server logs").scrollTo(100));

    // The page records a scroll from its scroll event, a moment after the action returns.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const scrolled = await page.evaluate(() =>
      Number(document.getElementById("server")?.dataset.scroll),
    );

    return {
      _success: run.outcome === "acted" && scrolled >= 90,
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
