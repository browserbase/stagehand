import asyncio
import os
from typing import Any

from openai import AsyncOpenAI
from openai.types.decision import Answer
from openai.types.decision_create_params import Question

from stagehand import (
    DecisionBooleanQuestion,
    DecisionChoiceQuestion,
    DecisionContext,
    DecisionRequest,
    DecisionResult,
    Stagehand,
    local_browser,
)

OPENAI_API_KEY = os.environ["OPENAI_API_KEY"]
if not OPENAI_API_KEY:
    raise RuntimeError

openai = AsyncOpenAI(api_key=OPENAI_API_KEY)


async def main() -> None:
    browser = await local_browser.launch(headless=True)
    try:
        stagehand = await Stagehand.create(browser=browser, decision_model={"decide": decide})
        try:
            page = (await browser.context.pages())[0]
            if page is None:
                raise RuntimeError("Stagehand initialized without an active page")
            await page.goto("https://stagehand-eval-sites.vercel.app/sites/login/")

            await page.get_by_prompt("the email address field").fill("ada@example.com")

            print({"email": await page.locator("#email").input_value()})
        finally:
            await stagehand.close()
    finally:
        await browser.close()


async def decide(request: DecisionRequest, context: DecisionContext) -> DecisionResult:
    decision = await openai.decisions.create(
        model="gpt-6-luna",
        input="\n".join(part.text for part in request.state),
        questions=[openai_question(question) for question in request.questions.values()],
    )
    # OpenAI answers in the order the questions were asked.
    return DecisionResult.model_validate({
        "answers": {
            question_id: stagehand_answer(answer)
            for question_id, answer in zip(request.questions, decision.answers, strict=True)
        }
    })


def openai_question(question: DecisionChoiceQuestion | DecisionBooleanQuestion) -> Question:
    if not isinstance(question, DecisionChoiceQuestion):
        return {"type": "predicate", "instructions": question.instructions}
    return {
        "type": "choice",
        "instructions": question.instructions,
        "choices": [
            {"value": value, "description": description} if description else {"value": value}
            for value, description in question.criteria.items()
        ],
    }


def stagehand_answer(answer: Answer) -> dict[str, Any]:
    if answer.type == "choice":
        return {
            "type": "choice",
            "choice": answer.choice,
            "probabilities": {each.value: each.probability for each in answer.probabilities},
        }
    if answer.type == "predicate":
        return {"type": "boolean", "probability": answer.probability}
    return {"type": "refusal"}


if __name__ == "__main__":
    asyncio.run(main())
