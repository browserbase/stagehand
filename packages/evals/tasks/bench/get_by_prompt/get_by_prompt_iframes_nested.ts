import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_iframes_nested" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/nested-iframes/");

    const runs = await runPrompts([
      () =>
        page
          .locator("iframe.lvl1")
          .locator("iframe.lvl2")
          .locator("iframe.lvl3")
          .getByPrompt("the username field")
          .type("stagehand"),
    ]);
    const acted = runs.length === 1 && runs.every((run) => run.outcome === "acted");

    return {
      _success:
        acted &&
        (
          await page
            .locator('iframe.lvl1 >> iframe.lvl2 >> iframe.lvl3 >> input[name="username"]')
            .inputValue()
        )
          .toLowerCase()
          .trim() === "stagehand",
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
