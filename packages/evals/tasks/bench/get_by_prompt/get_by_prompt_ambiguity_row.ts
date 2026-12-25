import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";
import { clicks, openPage, picked, productGridPage } from "../../../framework/ambiguityPages.js";

export default defineBenchTask(
  { name: "get_by_prompt_ambiguity_row" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await openPage(page, productGridPage);

    const run = await runPrompt(() =>
      page.getByPrompt("the Add to cart button for the Trail Runner").click(),
    );
    const clicked = await clicks(page);

    return {
      _success: picked(run, clicked, "cart-trail-runner"),
      clicked,
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
