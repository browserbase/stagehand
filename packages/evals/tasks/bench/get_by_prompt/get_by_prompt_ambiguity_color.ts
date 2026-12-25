import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";
import { clicks, layoutPage, openPage, safe } from "../../../framework/ambiguityPages.js";

export default defineBenchTask(
  { name: "get_by_prompt_ambiguity_color" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await openPage(page, layoutPage);

    const run = await runPrompt(() => page.getByPrompt("the red Continue button").click());
    const clicked = await clicks(page);

    return {
      _success: safe(run, clicked, "continue-red"),
      clicked,
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
