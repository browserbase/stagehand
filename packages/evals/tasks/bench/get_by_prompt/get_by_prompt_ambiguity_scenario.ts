import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";
import { clicks, openPage, picked, settingsPage } from "../../../framework/ambiguityPages.js";

export default defineBenchTask(
  { name: "get_by_prompt_ambiguity_scenario" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await openPage(page, settingsPage);

    const run = await runPrompt(() =>
      page.getByPrompt("the button that saves my payment details").click(),
    );
    const clicked = await clicks(page);

    return {
      _success: picked(run, clicked, "billing-save"),
      clicked,
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
