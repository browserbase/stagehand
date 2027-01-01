import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_os_dropdown" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/nested-dropdown/");

    const runs = await runPrompts([
      () => page.getByPrompt("the 'License Type' dropdown").selectOption("Smog Check Technician"),
    ]);
    const acted = runs.length === 1 && runs.every((run) => run.outcome === "acted");

    return {
      _success:
        acted &&
        (await page.evaluate(
          () => document.querySelector("#licenseType option:checked")?.textContent ?? null,
        )) === "Smog Check Technician",
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
