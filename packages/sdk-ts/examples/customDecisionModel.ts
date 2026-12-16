import "dotenv/config";
import { createOpenAI } from "@ai-sdk/openai";
import {
  localBrowser,
  Stagehand,
  type DecisionAnswer,
  type DecisionContext,
  type DecisionRequest,
  type DecisionResult,
} from "../src/index.js";

const { OPENAI_API_KEY } = process.env;
if (!OPENAI_API_KEY) throw new Error();

const model = createOpenAI({ apiKey: OPENAI_API_KEY }).decisionModel("gpt-6-luna");

const browser = await localBrowser.launch({ headless: true });
const stagehand = await Stagehand.create({
  browser,
  decisionModel: { decide },
});

const [page] = await browser.context.pages();
await page.goto("https://stagehand-eval-sites.vercel.app/sites/login/");

await page.getByPrompt("the email address field").fill("ada@example.com");

console.log({ email: await page.locator("#email").inputValue() });

await stagehand.close();
await browser.close();

// Stagehand's questions have the same shape as the AI SDK's, so they pass straight through.
async function decide(request: DecisionRequest, context: DecisionContext): Promise<DecisionResult> {
  const result = await model.doDecide({
    state: request.state,
    questions: request.questions,
    abortSignal: context.signal,
  });

  const answers: Record<string, DecisionAnswer> = {};
  for (const [id, answer] of Object.entries(result.answers)) {
    if (answer.type !== "choice" && answer.type !== "boolean" && answer.type !== "refusal")
      throw new Error(`Unexpected ${answer.type} answer`);
    answers[id] = answer;
  }
  return { answers };
}
