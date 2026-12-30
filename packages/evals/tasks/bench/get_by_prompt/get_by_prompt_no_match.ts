import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_no_match" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    const url = "https://stagehand-eval-sites.vercel.app/sites/login/";
    await page.goto(url);

    const run = await runPrompt(() => page.getByPrompt("the delete account button").click());

    return {
      _success:
        run.outcome === "no_match" &&
        (await page.url()) === url &&
        !(await page.locator("#remember").isChecked()),
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
