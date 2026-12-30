import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_login_fill" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/login/");

    const run = await runPrompt(() =>
      page.getByPrompt("the email address field").fill("ada@example.com"),
    );

    return {
      _success:
        run.outcome === "acted" &&
        (await page.locator("#email").inputValue()) === "ada@example.com" &&
        (await page.locator("#password").inputValue()) === "",
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
