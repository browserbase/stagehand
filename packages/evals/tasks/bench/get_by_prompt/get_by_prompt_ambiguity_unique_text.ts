import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";
import { clicks, openPage, picked, settingsPage } from "../../../framework/ambiguityPages.js";

export default defineBenchTask(
  { name: "get_by_prompt_ambiguity_unique_text" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await openPage(page, settingsPage);

    const run = await runPrompt(() => page.getByPrompt("the Save all button").click());
    const clicked = await clicks(page);

    return {
      _success: picked(run, clicked, "save-all"),
      clicked,
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
