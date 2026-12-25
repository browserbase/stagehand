import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";
import {
  SETTINGS_SAVES,
  clicks,
  openPage,
  pickedOneOf,
  settingsPage,
} from "../../../framework/ambiguityPages.js";

export default defineBenchTask(
  { name: "get_by_prompt_ambiguity_bare_save" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await openPage(page, settingsPage);

    const run = await runPrompt(() => page.getByPrompt("the Save button").click());
    const clicked = await clicks(page);

    return {
      _success: pickedOneOf(run, clicked, SETTINGS_SAVES),
      clicked,
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
