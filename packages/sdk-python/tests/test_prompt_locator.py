import re
from collections.abc import Awaitable, Callable
from typing import assert_type, cast

import pytest
from pydantic import ValidationError

from stagehand import FilePayload, Locator, PromptLocator
from stagehand._generated.models import PageRef, PromptLocatorDescriptor
from stagehand.page import Page
from stagehand.rpc_client import RPCClient
from stagehand.stagehand import _serialize_locator

from ._support import RecordingRPCClient


def page_for(recording: RecordingRPCClient) -> Page:
    return Page(cast(RPCClient, recording), PageRef(page_id="p"))


async def test_prompt_is_lazy_and_snapshots_the_deterministic_prefix() -> None:
    recording = RecordingRPCClient({"locator.click": {"clicked": True}})
    page = page_for(recording)
    scope = (
        page
        .locator("iframe >> .card")
        .nth(1)
        .filter(has_text="Billing")
        .get_by_role("group", name="Settings")
        .get_by_text("Save", exact=True)
    )
    prefix = scope.descriptor.model_dump(exclude_unset=True)["chain"]
    prompt = assert_type(scope.get_by_prompt("save changes"), PromptLocator)
    assert type(prompt._actions.descriptor) is PromptLocatorDescriptor
    other = scope.get_by_prompt("discard changes")
    assert scope._chain is not None
    scope._chain.steps.clear()
    assert recording.calls == []
    await prompt.click(timeout=0)
    assert recording.calls[-1][1].model_dump(exclude_unset=True) == {
        "page_id": "p",
        "prompt": {"value": "save changes", "prefix": prefix},
        "options": {"timeout": 0},
    }
    await other.click()
    assert recording.calls[-1][1].model_dump(exclude_unset=True) == {
        "page_id": "p",
        "prompt": {"value": "discard changes", "prefix": prefix},
    }
    await assert_type(page.get_by_prompt("save anywhere"), PromptLocator).click()
    assert recording.calls[-1][1].model_dump(exclude_unset=True) == {
        "page_id": "p",
        "prompt": {"value": "save anywhere"},
    }


@pytest.mark.parametrize(
    "operation,act,fields,response",
    [
        (
            "click",
            lambda p: p.click(
                button="right", click_count=2, position={"x": 0, "y": 10}, timeout=50
            ),
            {
                "options": {
                    "button": "right",
                    "click_count": 2,
                    "position": {"x": 0, "y": 10},
                    "timeout": 50,
                }
            },
            {"clicked": True},
        ),
        ("hover", lambda p: p.hover(timeout=0), {"options": {"timeout": 0}}, {"hovered": True}),
        (
            "fill",
            lambda p: p.fill("hello", timeout=50),
            {"value": "hello", "options": {"timeout": 50}},
            {"filled": True},
        ),
        (
            "type",
            lambda p: p.type("hello", delay=0, timeout=50),
            {"text": "hello", "options": {"delay": 0, "timeout": 50}},
            {"typed": True},
        ),
        (
            "scroll_to",
            lambda p: p.scroll_to("bottom", timeout=50),
            {"percent": "bottom", "options": {"timeout": 50}},
            {"scrolled": True},
        ),
        (
            "send_click_event",
            lambda p: p.send_click_event(
                bubbles=False, cancelable=False, composed=False, detail=0, timeout=50
            ),
            {
                "options": {
                    "bubbles": False,
                    "cancelable": False,
                    "composed": False,
                    "detail": 0,
                    "timeout": 50,
                }
            },
            {"clicked": True},
        ),
        (
            "select_option",
            lambda p: p.select_option(["pro"], timeout=50),
            {"values": ["pro"], "options": {"timeout": 50}},
            ["pro"],
        ),
        (
            "set_input_files",
            lambda p: p.set_input_files(
                FilePayload("secret.txt", "secret", "text/plain", 123), timeout=50
            ),
            {
                "files": [
                    {
                        "name": "secret.txt",
                        "data": "c2VjcmV0",
                        "mime_type": "text/plain",
                        "last_modified": 123,
                    }
                ],
                "options": {"timeout": 50},
            },
            {"set": True},
        ),
    ],
)
async def test_action_arguments_and_return_values(
    operation: str,
    act: Callable[[PromptLocator], Awaitable[object]],
    fields: dict[str, object],
    response: object,
) -> None:
    recording = RecordingRPCClient({f"locator.{operation}": response})
    result = await act(page_for(recording).get_by_prompt("choose a control"))
    assert result == (["pro"] if operation == "select_option" else None)
    assert len(recording.calls) == 1
    method, params, _ = recording.calls[0]
    assert method == f"locator.{operation}"
    assert params.model_dump(mode="json", exclude_unset=True) == {
        "page_id": "p",
        "prompt": {"value": "choose a control"},
        **fields,
    }


@pytest.mark.parametrize("value", ["", " \n\t", None, 42, re.compile("Save"), {"value": "Save"}])
def test_invalid_prompts_fail_before_dispatch(value: object) -> None:
    recording = RecordingRPCClient()
    page = page_for(recording)
    with pytest.raises(ValidationError):
        page.get_by_prompt(cast(str, value))
    with pytest.raises(ValidationError):
        page.locator("main").get_by_prompt(cast(str, value))
    assert recording.calls == []


async def test_action_only_surface_rejects_masks_and_scopes() -> None:
    recording = RecordingRPCClient()
    page = page_for(recording)
    prompt = page.get_by_prompt("save")
    assert {name for name in dir(prompt) if not name.startswith("_")} == {
        "click",
        "hover",
        "fill",
        "type",
        "scroll_to",
        "send_click_event",
        "select_option",
        "set_input_files",
    }
    with pytest.raises((AttributeError, TypeError, ValueError)):
        await page.screenshot(mask=[cast("Locator", prompt)])
    with pytest.raises((AttributeError, TypeError, ValueError)):
        _serialize_locator(cast("Locator", prompt), "p", "act")
    assert recording.calls == []


async def test_action_failure_is_not_retried() -> None:
    error = RuntimeError("provider failed")
    recording = RecordingRPCClient({"locator.click": error})
    with pytest.raises(RuntimeError) as caught:
        await page_for(recording).get_by_prompt("save").click()
    assert caught.value is error
    assert len(recording.calls) == 1
