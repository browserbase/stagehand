import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_oversized_page_fill_email" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/oversized-page/");

    const run = await runPrompt(() =>
      page.getByPrompt("the email for order updates field").fill("ada@example.com"),
    );

    return {
      _success:
        run.outcome === "acted" &&
        (await page.locator("#email").inputValue()) === "ada@example.com",
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
