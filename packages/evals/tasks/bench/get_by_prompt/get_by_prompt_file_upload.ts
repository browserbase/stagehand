import { defineBenchTask } from "../../../framework/defineTask.js";
import { promptResult, runPrompt } from "../../../framework/promptAction.js";

export default defineBenchTask(
  { name: "get_by_prompt_file_upload" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    await page.goto("https://stagehand-eval-sites.vercel.app/sites/file-uploads/");

    const run = await runPrompt(() =>
      page.getByPrompt("the file input").setInputFiles({
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: "hello",
      }),
    );

    return {
      _success:
        run.outcome === "acted" &&
        (await page.evaluate(
          () => (document.getElementById("fileInput") as HTMLInputElement).files?.[0]?.name,
        )) === "notes.txt",
      ...promptResult([run]),
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
