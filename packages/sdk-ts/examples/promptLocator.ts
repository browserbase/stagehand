import "dotenv/config";
import { localBrowser, Stagehand } from "../src/index.js";

const { OPENAI_API_KEY } = process.env;
if (!OPENAI_API_KEY) throw new Error();

const browser = await localBrowser.launch({ headless: true });
const stagehand = await Stagehand.create({
  browser,
  decisionModel: {
    modelName: "openai/gpt-6-luna",
    apiKey: OPENAI_API_KEY,
  },
});

const [page] = await browser.context.pages();
await page.goto("https://stagehand-eval-sites.vercel.app/sites/login/");

await page.getByPrompt("the email address field").fill("ada@example.com");
await page.getByPrompt("the password field").fill("correct horse battery staple");

// A locator before getByPrompt() narrows what the model chooses from.
await page.locator("form").getByPrompt("the remember me checkbox").click();

console.log({
  email: await page.locator("#email").inputValue(),
  remembered: await page.locator("#remember").isChecked(),
});

await stagehand.close();
await browser.close();
