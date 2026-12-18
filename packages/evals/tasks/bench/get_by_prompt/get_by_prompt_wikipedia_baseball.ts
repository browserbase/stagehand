import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_wikipedia_baseball" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    // The page closes its bottom navigation boxes after load, hiding links a prompt may pick.
    await page.goto("https://en.wikipedia.org/wiki/Baseball", { waitUntil: "networkidle" });

    const run = await runPrompt(() =>
      page.getByPrompt("the link to the hit and run section").click(),
    );

    // The click returns before the navigation it starts has finished.
    const deadline = Date.now() + 5000;
    while (!/hit[_-]and[_-]run/iu.test(await page.url()) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 250));

    return {
      _success: run.outcome === "acted" && /hit[_-]and[_-]run/iu.test(await page.url()),
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
