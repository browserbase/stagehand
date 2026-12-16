import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";
import type { Stagehand } from "@browserbasehq/stagehand";

async function openedPage(stagehand: Stagehand): Promise<string | undefined> {
  await stagehand.browser.context.activePage();
  const pages = await stagehand.browser.context.pages();
  return pages.length === 2 ? pages[1]!.url() : undefined;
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
      _success: acted && (await openedPage(stagehand))?.endsWith("/new-tab/other.html") === true,
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
