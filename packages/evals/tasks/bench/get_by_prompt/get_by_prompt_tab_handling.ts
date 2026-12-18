import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";
import type { Stagehand } from "@browserbasehq/stagehand";

async function openedOtherPage(stagehand: Stagehand): Promise<boolean> {
  await stagehand.browser.context.activePage();
  const [first, second, ...rest] = await stagehand.browser.context.pages();
  if (!first || !second || rest.length) return false;
  return (
    (await second.url()).endsWith("/new-tab/other.html") &&
    (await first.locator("h1").innerText()).includes("Welcome!") &&
    (await second.locator("h1").innerText()).includes("You’re on the other page")
  );
}

export default defineBenchTask(
  { name: "get_by_prompt_tab_handling" },
  async ({ debugUrl, sessionUrl, stagehand, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/new-tab/");

    const runs = await runPrompts([
      () => page.getByPrompt("the button to open the other page").click(),
    ]);
    const acted = runs.length === 1 && runs.every((run) => run.outcome === "acted");

    return {
      _success: acted && (await openedOtherPage(stagehand)),
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
