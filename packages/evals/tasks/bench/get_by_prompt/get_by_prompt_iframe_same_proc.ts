import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_iframe_same_proc" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/iframe-same-proc/");

    const runs = await runPrompts([
      () => page.locator("iframe").getByPrompt("the 'your name' field").type("stagehand"),
      () =>
        page.locator("iframe").getByPrompt("the favorite colour dropdown").selectOption("Green"),
    ]);
    const acted = runs.length === 2 && runs.every((run) => run.outcome === "acted");

    return {
      _success:
        acted &&
        (await page.evaluate(() => {
          const doc = document.querySelector("iframe")?.contentDocument;
          const name = doc?.querySelector<HTMLInputElement>('input[placeholder="Alice"]');
          const colour = doc?.querySelector("select");
          return (
            name?.value.toLowerCase().trim() === "stagehand" &&
            colour?.value.toLowerCase().trim() === "green"
          );
        })),
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
