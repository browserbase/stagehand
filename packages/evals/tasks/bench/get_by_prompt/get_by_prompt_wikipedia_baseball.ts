import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_wikipedia_baseball" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://en.wikipedia.org/wiki/Baseball");

    const run = await runPrompt(() =>
      page.getByPrompt("the link to the hit and run section").click(),
    );

    return {
      _success: run.outcome === "acted" && /hit[_-]and[_-]run/iu.test(await page.url()),
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
