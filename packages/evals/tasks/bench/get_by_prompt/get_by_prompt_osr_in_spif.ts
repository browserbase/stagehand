import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_osr_in_spif" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/open-shadow-root-in-spif/");

    const runs = await runPrompts([() => page.locator("iframe").getByPrompt("the button").click()]);
    const acted = runs.length === 1 && runs.every((run) => run.outcome === "acted");

    return {
      _success:
        acted &&
        (await page.locator("iframe").getByText("button successfully clicked").isVisible()),
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
