import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_hidden_input_dropdown" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/hidden-input-dropdown/");

    const runs = await runPrompts([
      () => page.getByPrompt("the 'Favourite Colour' dropdown").click(),
    ]);
    const acted = runs.length === 1 && runs.every((run) => run.outcome === "acted");

    return {
      _success:
        acted &&
        (await page.evaluate(() =>
          document.getElementById("colourDropdown")!.classList.contains("open"),
        )),
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
