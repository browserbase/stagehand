import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";
import { clicks, layoutPage, openPage, picked } from "../../../framework/ambiguityPages.js";

export default defineBenchTask(
  { name: "get_by_prompt_ambiguity_landmark" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await openPage(page, layoutPage);

    const run = await runPrompt(() => page.getByPrompt("the Sign in button in the footer").click());
    const clicked = await clicks(page);

    return {
      _success: picked(run, clicked, "footer-sign-in"),
      clicked,
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
