import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";
import { clicks, openPage, picked, settingsPage } from "../../../framework/ambiguityPages.js";

export default defineBenchTask(
  { name: "get_by_prompt_ambiguity_anchor" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await openPage(page, settingsPage);

    const run = await runPrompt(() =>
      page.getByPrompt("the Edit button next to the email address").click(),
    );
    const clicked = await clicks(page);

    return {
      _success: picked(run, clicked, "profile-email-edit"),
      clicked,
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
