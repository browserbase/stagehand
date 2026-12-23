import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_multi_scroll_open_file" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/multi-scroll/");

    const run = await runPrompt(() => page.getByPrompt("the config/deploy.yml file").click());

    return {
      _success:
        run.outcome === "acted" &&
        (await page.evaluate(() => document.title)) === "open-config/deploy.yml",
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
