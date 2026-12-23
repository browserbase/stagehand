import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompts } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_iframe_form_filling" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/iframe-form-filling/");

    const runs = await runPrompts([
      () => page.locator("iframe").getByPrompt("the first name field").type("nunya"),
      () => page.locator("iframe").getByPrompt("the last name field").type("business"),
      () => page.locator("iframe").getByPrompt("the email field").type("test@email.com"),
      () => page.locator("iframe").getByPrompt("phone as the preferred contact method").click(),
      () => page.locator("iframe").getByPrompt("the message box").type("yooooooooooooooo"),
    ]);
    const acted = runs.length === 5 && runs.every((run) => run.outcome === "acted");

    return {
      _success:
        acted &&
        (await page.locator('iframe >> input[placeholder="Jane"]').inputValue()) === "nunya" &&
        (await page.locator('iframe >> input[placeholder="Doe"]').inputValue()) === "business" &&
        (await page.locator('iframe >> input[placeholder="jane@example.com"]').inputValue()) ===
          "test@email.com" &&
        (await page
          .locator("iframe >> xpath=/html/body/main/section[1]/form/fieldset/label[2]/input")
          .isChecked()) &&
        (await page.locator('iframe >> textarea[placeholder="Say hello…"]').inputValue()) ===
          "yooooooooooooooo",
      ...promptResult(runs),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
