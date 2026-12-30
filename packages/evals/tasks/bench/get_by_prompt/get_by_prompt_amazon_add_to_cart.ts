import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_amazon_add_to_cart" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/amazon/");

    const runs = await runPrompts([
      () => page.getByPrompt("the Add to Cart button").click(),
      () => page.getByPrompt("the Proceed to checkout button").click(),
    ]);
    const acted = runs.length === 2 && runs.every((run) => run.outcome === "acted");

    return {
      _success:
        acted &&
        (await page.url()) === "https://stagehand-eval-sites.vercel.app/sites/amazon/sign-in.html",
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
