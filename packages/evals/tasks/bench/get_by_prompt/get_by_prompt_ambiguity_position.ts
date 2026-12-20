import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";
import { clicks, layoutPage, openPage, picked } from "../../../framework/ambiguityPages.js";

export default defineBenchTask(
  { name: "get_by_prompt_ambiguity_position" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await openPage(page, layoutPage);

    const run = await runPrompt(() =>
      page.getByPrompt("the Continue button in the top right").click(),
    );
    const clicked = await clicks(page);

    return {
      _success: picked(run, clicked, "continue-blue"),
      clicked,
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
