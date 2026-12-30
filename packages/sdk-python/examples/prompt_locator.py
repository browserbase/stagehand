import asyncio
import os

from stagehand import Stagehand, local_browser

OPENAI_API_KEY = os.environ["OPENAI_API_KEY"]
if not OPENAI_API_KEY:
    raise RuntimeError


async def main() -> None:
    browser = await local_browser.launch(headless=True)
    try:
        stagehand = await Stagehand.create(
            browser=browser,
            decision_model="openai/gpt-6-luna",
            decision_model_api_key=OPENAI_API_KEY,
        )
        try:
            page = (await browser.context.pages())[0]
            if page is None:
                raise RuntimeError("Stagehand initialized without an active page")
            await page.goto("https://stagehand-eval-sites.vercel.app/sites/login/")

            await page.get_by_prompt("the email address field").fill("ada@example.com")
            await page.get_by_prompt("the password field").fill("correct horse battery staple")

            # A locator before get_by_prompt() narrows what the model chooses from.
            await page.locator("form").get_by_prompt("the remember me checkbox").click()

            print({
                "email": await page.locator("#email").input_value(),
                "remembered": await page.locator("#remember").is_checked(),
            })
        finally:
            await stagehand.close()
    finally:
        await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
