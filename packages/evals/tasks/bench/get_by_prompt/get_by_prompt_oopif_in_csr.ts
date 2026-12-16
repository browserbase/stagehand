import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_oopif_in_csr" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/oopif-in-closed-shadow-dom/");

    const runs = await runPrompts([
      () => page.locator("iframe").getByPrompt("the first name field").fill("nunya"),
    ]);
    const acted = runs.length === 1 && runs.every((run) => run.outcome === "acted");

    return {
      _success:
        acted &&
        (await page.locator('iframe >> input[placeholder="Jane"]').inputValue()) === "nunya",
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
