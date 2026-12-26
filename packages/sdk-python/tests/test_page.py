from __future__ import annotations

import asyncio
import inspect
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import TypeVar, cast, overload

import pytest
from pydantic import BaseModel, RootModel, ValidationError
from typing_extensions import override

from stagehand import (
    PagePDFMargin,
    Request,
    Response,
    WebMCPInvocation,
    WebMCPTool,
    WebMCPToolResponse,
)
from stagehand._generated.models import (
    NavigationResponseDescriptor,
    PageCDPEventNotification,
    PageClickParams,
    PageDragAndDropParams,
    PageEvaluateResult,
    PageEventNotification,
    PageGotoParams,
    PageHoverParams,
    PageIdParams,
    PageNavigationResult,
    PageOffParams,
    PageOnParams,
    PagePDFParams,
    PagePDFResult,
    PageRef,
    PageScrollParams,
    PageSetViewportSizeParams,
    PageUrlResult,
    PageVoidResult,
    PageWebMCPCancelInvocationParams,
    PageWebMCPInvocationResultParams,
    PageWebMCPInvokeToolParams,
    PageWebMCPToolsParams,
    PageWebMCPToolsResult,
    RequestIdParams,
    ResponseIdParams,
    SnapshotResult,
    WebMCPInvocationDescriptor,
    WebMCPResultOptions,
    WebMCPToolIdentity,
    WebMCPToolsOptions,
)
from stagehand._generated.models import (
    WebMCPInvocationStatus as WireWebMCPInvocationStatus,
)
from stagehand._generated.models import (
    WebMCPToolResponse as WireWebMCPToolResponse,
)
from stagehand.page import Page, PageEventName
from stagehand.rpc_client import RPCClient, RPCError, _JSONRPCError

from ._support import RecordingRPCClient


class EvaluationResult(BaseModel):
    answer: bool


ResultT = TypeVar("ResultT", bound=BaseModel)
RootResultT = TypeVar("RootResultT")


@pytest.mark.asyncio
async def test_page_navigation_uses_generated_wire_models_and_updates_the_page_reference() -> None:
    recording = RecordingRPCClient({
        "page.goto": PageNavigationResult(
            page=PageRef(page_id="page-2", url="https://example.com"),
            response=NavigationResponseDescriptor(
                response_id="response-1",
                url="https://example.com",
                status=200,
                status_text="OK",
                headers={"content-type": "text/html"},
                from_service_worker=False,
            ),
        ),
        "page.title": "Example Domain",
        "response.request": {
            "request": {
                "request_id": "request-1",
                "url": "https://example.com",
                "method": "GET",
                "headers": {"accept": "text/html"},
                "has_post_data": False,
                "resource_type": "document",
                "is_navigation_request": True,
                "frame_id": "frame-1",
            }
        },
    })
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))

    returned = await page.goto(
        "https://example.com",
        wait_until="domcontentloaded",
        timeout=5_000,
    )
    title = await page.title()

    assert isinstance(returned, Response)
    assert returned.url == "https://example.com"
    assert page.page_id == "page-2"
    assert title == "Example Domain"
    method, params, result_model = recording.calls[0]
    assert method == "page.goto"
    assert params == PageGotoParams.model_validate({
        "page_id": "page-1",
        "url": "https://example.com",
        "options": {"wait_until": "domcontentloaded", "timeout": 5_000},
    })
    assert result_model is PageNavigationResult

    request = await returned.request()
    assert request is not None
    assert request.url == returned.url
    assert request.is_navigation_request is True
    assert request.resource_type == "document"
    assert await returned.request() is request
    method, params, _ = recording.calls[-1]
    assert (method, params) == ("response.request", ResponseIdParams(response_id="response-1"))


@pytest.mark.parametrize(
    ("rpc_method", "navigate"),
    [
        ("page.reload", lambda page: page.reload()),
        ("page.go_back", lambda page: page.go_back()),
        ("page.go_forward", lambda page: page.go_forward()),
    ],
)
@pytest.mark.asyncio
async def test_page_navigation_methods_wrap_non_null_responses(
    rpc_method: str,
    navigate: Callable[[Page], Awaitable[Response | None]],
) -> None:
    recording = RecordingRPCClient({
        rpc_method: PageNavigationResult(
            page=PageRef(page_id="page-2", url="https://example.com/final"),
            response=NavigationResponseDescriptor(
                response_id="response-1",
                url="https://example.com/final",
                status=201,
                status_text="Created",
                headers={"content-type": "text/html"},
                from_service_worker=True,
            ),
        )
    })
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))

    response = await navigate(page)

    assert isinstance(response, Response)
    assert response.url == "https://example.com/final"
    assert response.status == 201
    assert response.from_service_worker is True
    assert page.page_id == "page-2"
    assert len(recording.calls) == 1
    method, _, result_model = recording.calls[0]
    assert method == rpc_method
    assert result_model is PageNavigationResult


@pytest.mark.asyncio
async def test_page_navigation_methods_return_none_without_a_network_response() -> None:
    recording = RecordingRPCClient({
        "page.reload": PageNavigationResult(
            page=PageRef(page_id="page-2"),
            response=None,
        ),
        "page.go_back": PageNavigationResult(
            page=PageRef(page_id="page-3"),
            response=None,
        ),
        "page.go_forward": PageNavigationResult(
            page=PageRef(page_id="page-4"),
            response=None,
        ),
    })
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))

    assert await page.reload() is None
    assert page.page_id == "page-2"
    assert await page.go_back() is None
    assert page.page_id == "page-3"
    assert await page.go_forward() is None
    assert page.page_id == "page-4"

    assert [method for method, _, _ in recording.calls] == [
        "page.reload",
        "page.go_back",
        "page.go_forward",
    ]


@pytest.mark.asyncio
async def test_page_url_returns_a_scalar_string() -> None:
    recording = RecordingRPCClient({"page.url": "https://example.com/path"})
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))

    assert await page.url() == "https://example.com/path"
    assert recording.calls == [
        ("page.url", PageIdParams(page_id="page-1"), PageUrlResult),
    ]


@pytest.mark.asyncio
async def test_page_pdf_returns_bytes_writes_path_and_serializes_options(tmp_path: Path) -> None:
    recording = RecordingRPCClient({"page.pdf": PagePDFResult(data="JVBERi0xLjcK")})
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    output_path = tmp_path / "page.pdf"

    data = await page.pdf(
        landscape=True,
        print_background=True,
        width=8.5,
        height=11,
        margin={"top": 0.25, "bottom": 0},
        tagged=False,
        outline=False,
        timeout=0,
        path=output_path,
    )

    assert data == b"%PDF-1.7\n"
    assert output_path.read_bytes() == data
    method, params, result_model = recording.calls[0]
    assert method == "page.pdf"
    assert isinstance(params, PagePDFParams)
    assert params.model_dump(mode="json", exclude_unset=True) == {
        "page_id": "page-1",
        "options": {
            "landscape": True,
            "print_background": True,
            "width": 8.5,
            "height": 11,
            "margin": {"top": 0.25, "bottom": 0},
            "tagged": False,
            "outline": False,
            "timeout": 0,
        },
    }
    assert result_model is PagePDFResult


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("margin", "expected_options"),
    [
        (None, None),
        ({}, {"margin": {}}),
        ({"left": 0}, {"margin": {"left": 0}}),
    ],
)
async def test_page_pdf_preserves_omitted_and_empty_options(
    margin: PagePDFMargin | None, expected_options: dict[str, object] | None
) -> None:
    recording = RecordingRPCClient({"page.pdf": PagePDFResult(data="JVBERi0xLjcK")})
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))

    await page.pdf(margin=margin)

    expected: dict[str, object] = {"page_id": "page-1"}
    if expected_options is not None:
        expected["options"] = expected_options
    assert recording.calls[0][1].model_dump(mode="json", exclude_unset=True) == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("dsf", "is_mobile", "has_touch", "expected_options"),
    [
        (None, None, None, None),
        (2, None, None, {"device_scale_factor": 2}),
        (None, True, None, {"is_mobile": True}),
        (None, False, None, {"is_mobile": False}),
        (None, None, False, {"has_touch": False}),
        (3, True, True, {"device_scale_factor": 3, "is_mobile": True, "has_touch": True}),
    ],
)
async def test_page_set_viewport_size_serializes_set_fields_and_explicit_false(
    dsf: float | None,
    is_mobile: bool | None,
    has_touch: bool | None,
    expected_options: dict[str, object] | None,
) -> None:
    recording = RecordingRPCClient({"page.set_viewport_size": {"ok": True}})
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))

    await page.set_viewport_size(
        390, 844, device_scale_factor=dsf, is_mobile=is_mobile, has_touch=has_touch
    )

    method, params, result_model = recording.calls[0]
    assert method == "page.set_viewport_size"
    assert isinstance(params, PageSetViewportSizeParams)
    assert result_model is PageVoidResult
    expected: dict[str, object] = {"page_id": "page-1", "width": 390, "height": 844}
    if expected_options is not None:
        expected["options"] = expected_options
    assert params.model_dump(mode="json", by_alias=True, exclude_unset=True) == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("event", ["toolsadded", "toolsremoved", "unknown", ""])
async def test_page_on_rejects_unsupported_events_before_subscribing(event: str) -> None:
    recording = RecordingRPCClient({})
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    with pytest.raises(ValueError, match='page.on only supports "console" events'):
        await page.on(cast(PageEventName, event), lambda _: None)
    assert recording.calls == []
    assert recording.notifications == {}
    assert not page._event_subscriptions


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["on", "on_console"])
async def test_page_on_delivers_canonical_console_events_and_unsubscribes(method: str) -> None:
    recording = RecordingRPCClient({"page.on": {"ok": True}, "page.off": {"ok": True}})
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    events = []

    subscription = (
        await page.on("console", events.append)
        if method == "on"
        else await page.on_console(events.append)
    )
    _, on_params, _ = recording.calls[0]
    assert isinstance(on_params, PageOnParams)
    _, raw_listener = recording.notifications["page.cdp_event"]
    listener = cast(Callable[[PageCDPEventNotification], object], raw_listener)
    notification = PageCDPEventNotification.model_validate({
        "subscription_id": on_params.subscription_id,
        "event": {
            "page_id": "page-1",
            "method": "Runtime.consoleAPICalled",
            "params": {"type": "log", "executionContextId": 1},
            "session_id": "session-1",
            "target_id": "target-1",
        },
    })
    result = listener(notification)
    if inspect.isawaitable(result):
        await result

    assert [event.model_dump(mode="json") for event in events] == [
        {
            "page_id": "page-1",
            "method": "Runtime.consoleAPICalled",
            "params": {"type": "log", "executionContextId": 1},
            "session_id": "session-1",
            "target_id": "target-1",
        }
    ]

    await subscription.unsubscribe()
    assert recording.calls[1] == (
        "page.off",
        PageOffParams(subscription_id=on_params.subscription_id),
        PageVoidResult,
    )
    assert "page.cdp_event" not in recording.notifications


@pytest.mark.asyncio
async def test_tools_added_delivers_callable_tools_and_filters_events() -> None:
    recording = RecordingRPCClient({
        "page.on": {"ok": True},
        "page.off": {"ok": True},
        "page.webmcp_invoke_tool": WebMCPInvocationDescriptor.model_validate({
            "invocation_id": "invocation-1",
            "frame_id": "child",
            "tool_name": "search",
            "input": {"searchQuery": "hello"},
        }),
    })
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    received: list[WebMCPTool] = []

    async def added(tools: list[WebMCPTool]) -> None:
        received.extend(tools)
        await tools[0].invoke(input={"searchQuery": "hello"})

    subscription = await page.on_tools_added(added)
    params = recording.calls[0][1]
    assert isinstance(params, PageOnParams)
    assert params.include_tool_ids is True
    model, raw_listener = recording.notifications["page.event"]
    assert model is PageEventNotification
    listener = cast(Callable[[PageEventNotification], Awaitable[None]], raw_listener)
    payload = {
        "subscription_id": params.subscription_id,
        "page_id": "page-1",
        "session_id": "child",
        "target_id": "child",
        "event": "toolsadded",
        "tools": [
            {
                "tool_id": "search-id",
                "name": "search",
                "description": "Search",
                "frame_id": "child",
                "input_schema": {"properties": {"searchQuery": {"type": "string"}}},
            }
        ],
    }
    await listener(PageEventNotification.model_validate({**payload, "subscription_id": "other"}))
    await listener(
        PageEventNotification.model_validate({
            **payload,
            "event": "toolsremoved",
            "tools": [{"name": "search", "frame_id": "child"}],
        })
    )
    assert received == []
    await listener(PageEventNotification.model_validate(payload))
    assert len(received) == 1
    assert isinstance(received[0], WebMCPTool)
    assert received[0].tool_id == "search-id"
    assert received[0].input_schema == {"properties": {"searchQuery": {"type": "string"}}}
    assert recording.calls[1][1] == PageWebMCPInvokeToolParams.model_validate({
        "page_id": "page-1",
        "frame_id": "child",
        "tool_name": "search",
        "tool_id": "search-id",
        "input": {"searchQuery": "hello"},
    })
    await subscription.unsubscribe()
    assert "page.event" not in recording.notifications


@pytest.mark.asyncio
@pytest.mark.parametrize("tool_id", [None, "search-id"], ids=["legacy", "registration-id"])
async def test_tools_removed_delivers_identities_without_wrappers(tool_id: str | None) -> None:
    recording = RecordingRPCClient({"page.on": {"ok": True}, "page.off": {"ok": True}})
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    received: list[WebMCPToolIdentity] = []
    subscription = await page.on_tools_removed(received.extend)
    params = recording.calls[0][1]
    assert isinstance(params, PageOnParams)
    assert params.include_tool_ids is True
    listener = cast(
        Callable[[PageEventNotification], Awaitable[None]], recording.notifications["page.event"][1]
    )
    payload = {
        "subscription_id": params.subscription_id,
        "page_id": "page-1",
        "session_id": "child",
        "target_id": "child",
        "event": "toolsremoved",
        "tools": [{"name": "search", "frame_id": "child"}],
    }
    if tool_id is not None:
        payload["tools"][0]["tool_id"] = tool_id
    await listener(
        PageEventNotification.model_validate({
            **payload,
            "event": "toolsadded",
            "tools": [{"name": "search", "frame_id": "child", "description": "Search"}],
        })
    )
    assert received == []
    await listener(PageEventNotification.model_validate(payload))
    assert received == [WebMCPToolIdentity(name="search", frame_id="child", tool_id=tool_id)]
    assert not hasattr(received[0], "invoke")
    await subscription.unsubscribe()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "method", ["on_tools_added", "on_tools_removed", "on_response", "on_request"]
)
async def test_tool_hook_registration_failure_cleans_up(method: str) -> None:
    recording = RecordingRPCClient({
        "page.on": RuntimeError("registration failed"),
        "page.off": {"ok": True},
    })
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    with pytest.raises(RuntimeError, match="registration failed"):
        await getattr(page, method)(lambda _: None)
    assert "page.event" not in recording.notifications


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "method",
    ["on", "on_console", "on_tools_added", "on_tools_removed", "on_response", "on_request"],
)
@pytest.mark.parametrize("cleanup_fails", [False, True])
@pytest.mark.parametrize("failure_kind", ["cancellation", "timeout", "remote_error"])
async def test_unsuccessful_registration_unsubscribes_remotely(
    method: str, cleanup_fails: bool, failure_kind: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    failure = RuntimeError("cleanup failed")
    registration_error = (
        TimeoutError("page.on timed out")
        if failure_kind == "timeout"
        else RuntimeError("registration failed")
    )
    recording = RecordingRPCClient({"page.off": failure if cleanup_fails else {"ok": True}})
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    started = asyncio.Event()
    send = recording.send

    async def blocking_send(
        method: str, params: BaseModel, result_model: type[BaseModel]
    ) -> object:
        if method == "page.on":
            recording.calls.append((method, params, result_model))
            started.set()
            if failure_kind == "cancellation":
                await asyncio.Future[None]()
            raise registration_error
        return await send(method, params, result_model)

    monkeypatch.setattr(recording, "send", blocking_send)
    loop = asyncio.get_running_loop()
    original_handler = loop.get_exception_handler()
    reported: list[dict[str, object]] = []
    loop.set_exception_handler(lambda _loop, context: reported.append(context))
    registration = asyncio.create_task(
        page.on("console", lambda _: None)
        if method == "on"
        else getattr(page, method)(lambda _: None)
    )
    try:
        await asyncio.wait_for(started.wait(), timeout=1)
        if failure_kind == "cancellation":
            registration.cancel()
        with pytest.raises(
            asyncio.CancelledError if failure_kind == "cancellation" else type(registration_error)
        ) as caught:
            await registration
        if failure_kind != "cancellation":
            assert caught.value is registration_error
        assert [name for name, _, _ in recording.calls] == ["page.on", "page.off"]
        on_params = cast(PageOnParams, recording.calls[0][1])
        off_params = cast(PageOffParams, recording.calls[1][1])
        assert off_params.subscription_id == on_params.subscription_id
        assert recording.notifications == {}
        if cleanup_fails:
            assert len(reported) == 1
            assert reported[0]["exception"] is failure
            assert len(page._event_subscriptions) == 1
            recording.responses["page.off"] = {"ok": True}
            recording.responses["page.close"] = {"closed": True}
            await page.close()
            assert not page._event_subscriptions
        else:
            assert reported == []
            assert not page._event_subscriptions
    finally:
        registration.cancel()
        await asyncio.gather(registration, return_exceptions=True)
        loop.set_exception_handler(original_handler)


@pytest.mark.asyncio
async def test_page_on_cleans_up_local_state_when_remote_registration_fails() -> None:
    recording = RecordingRPCClient({
        "page.on": RuntimeError("registration failed"),
        "page.off": {"ok": True},
        "page.close": {"closed": True},
    })
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))

    with pytest.raises(RuntimeError, match="registration failed"):
        await page.on("console", lambda _: None)

    assert "page.cdp_event" not in recording.notifications
    await page.close()
    assert [method for method, _, _ in recording.calls] == ["page.on", "page.off", "page.close"]


@pytest.mark.asyncio
async def test_page_on_delivers_events_in_order_across_page_owned_cdp_sessions() -> None:
    recording = RecordingRPCClient({"page.on": {"ok": True}, "page.off": {"ok": True}})
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    sessions: list[str] = []
    subscription = await page.on(
        "console",
        lambda event: sessions.append(event.session_id),
    )
    _, on_params, _ = recording.calls[0]
    assert isinstance(on_params, PageOnParams)
    _, raw_listener = recording.notifications["page.cdp_event"]
    listener = cast(Callable[[PageCDPEventNotification], object], raw_listener)

    for session_id, target_id in (
        ("main-session", "main-target"),
        ("oopif-session", "oopif-target"),
    ):
        result = listener(
            PageCDPEventNotification.model_validate({
                "subscription_id": on_params.subscription_id,
                "event": {
                    "page_id": "page-1",
                    "method": "Runtime.consoleAPICalled",
                    "params": {"type": "log", "executionContextId": 1},
                    "session_id": session_id,
                    "target_id": target_id,
                },
            })
        )
        if inspect.isawaitable(result):
            await result

    assert sessions == ["main-session", "oopif-session"]
    await subscription.unsubscribe()


@pytest.mark.asyncio
async def test_page_close_unsubscribes_event_listeners_before_closing() -> None:
    recording = RecordingRPCClient({
        "page.on": {"ok": True},
        "page.off": {"ok": True},
        "page.close": {"closed": True},
    })
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    await page.on("console", lambda _: None)

    await page.close()

    assert [method for method, _, _ in recording.calls] == [
        "page.on",
        "page.off",
        "page.close",
    ]
    assert "page.cdp_event" not in recording.notifications


@pytest.mark.asyncio
async def test_unsubscribe_continues_after_calling_task_is_cancelled() -> None:
    class BlockingPageOffRPCClient(RecordingRPCClient):
        def __init__(self) -> None:
            super().__init__({"page.on": {"ok": True}})
            self.page_off_started = asyncio.Event()
            self.release_page_off = asyncio.Event()

        @overload
        async def send(
            self,
            method: str,
            params: BaseModel,
            result_model: type[RootModel[RootResultT]],
        ) -> RootResultT: ...

        @overload
        async def send(
            self,
            method: str,
            params: BaseModel,
            result_model: type[ResultT],
        ) -> ResultT: ...

        @override
        async def send(
            self,
            method: str,
            params: BaseModel,
            result_model: type[BaseModel],
        ) -> object:
            if method != "page.off":
                return await super().send(method, params, result_model)
            self.calls.append((method, params, result_model))
            self.page_off_started.set()
            await self.release_page_off.wait()
            return PageVoidResult(ok=True)

    recording = BlockingPageOffRPCClient()
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    subscription = await page.on("console", lambda _: None)
    unsubscribe = asyncio.create_task(subscription.unsubscribe())
    await recording.page_off_started.wait()

    unsubscribe.cancel()
    with pytest.raises(asyncio.CancelledError):
        await unsubscribe

    recording.release_page_off.set()
    await subscription.unsubscribe()
    assert [method for method, _, _ in recording.calls] == ["page.on", "page.off"]


@pytest.mark.asyncio
async def test_unsubscribe_retries_after_page_off_failure() -> None:
    recording = RecordingRPCClient({
        "page.on": {"ok": True},
        "page.off": RuntimeError("temporary page.off failure"),
    })
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    subscription = await page.on("console", lambda _: None)

    with pytest.raises(RuntimeError, match="temporary page.off failure"):
        await subscription.unsubscribe()
    assert "page.cdp_event" in recording.notifications

    recording.responses["page.off"] = {"ok": True}
    await subscription.unsubscribe()

    assert [method for method, _, _ in recording.calls] == [
        "page.on",
        "page.off",
        "page.off",
    ]
    assert "page.cdp_event" not in recording.notifications


@pytest.mark.asyncio
async def test_unsubscribe_reports_background_failure_after_caller_cancellation() -> None:
    class FailingPageOffRPCClient(RecordingRPCClient):
        def __init__(self) -> None:
            super().__init__({"page.on": {"ok": True}})
            self.page_off_started = asyncio.Event()
            self.release_page_off = asyncio.Event()
            self.fail_page_off = True

        @overload
        async def send(
            self,
            method: str,
            params: BaseModel,
            result_model: type[RootModel[RootResultT]],
        ) -> RootResultT: ...

        @overload
        async def send(
            self,
            method: str,
            params: BaseModel,
            result_model: type[ResultT],
        ) -> ResultT: ...

        @override
        async def send(
            self,
            method: str,
            params: BaseModel,
            result_model: type[BaseModel],
        ) -> object:
            if method != "page.off":
                return await super().send(method, params, result_model)
            self.calls.append((method, params, result_model))
            self.page_off_started.set()
            await self.release_page_off.wait()
            if self.fail_page_off:
                self.fail_page_off = False
                raise RuntimeError("background page.off failure")
            return PageVoidResult(ok=True)

    recording = FailingPageOffRPCClient()
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    subscription = await page.on("console", lambda _: None)
    loop = asyncio.get_running_loop()
    original_handler = loop.get_exception_handler()
    reported: list[dict[str, object]] = []
    failure_reported = asyncio.Event()

    def exception_handler(_loop: asyncio.AbstractEventLoop, context: dict[str, object]) -> None:
        reported.append(context)
        failure_reported.set()

    loop.set_exception_handler(exception_handler)
    try:
        unsubscribe = asyncio.create_task(subscription.unsubscribe())
        await recording.page_off_started.wait()
        unsubscribe.cancel()
        with pytest.raises(asyncio.CancelledError):
            await unsubscribe

        recording.release_page_off.set()
        await asyncio.wait_for(failure_reported.wait(), timeout=1)
        assert reported[0]["message"] == (
            "Stagehand page event unsubscribe failed after caller cancellation"
        )
        assert isinstance(reported[0]["exception"], RuntimeError)

        await subscription.unsubscribe()
        assert [method for method, _, _ in recording.calls] == [
            "page.on",
            "page.off",
            "page.off",
        ]
    finally:
        loop.set_exception_handler(original_handler)


@pytest.mark.asyncio
async def test_page_coordinate_interactions_return_none() -> None:
    void_result = PageVoidResult(ok=True)
    recording = RecordingRPCClient({
        "page.click": void_result,
        "page.hover": void_result,
        "page.scroll": void_result,
        "page.drag_and_drop": void_result,
    })
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))

    assert await page.click(10, 20, button="right", click_count=2) is None
    assert await page.hover(30, 40) is None
    assert await page.scroll(50, 60, -25, 400) is None
    assert (
        await page.drag_and_drop(
            1,
            2,
            3,
            4,
            button="left",
            steps=5,
            delay=10,
            route=[
                {"x": 1, "y": 2},
                {"x": 2, "y": 5},
                {"x": 3, "y": 4},
            ],
        )
        is None
    )

    assert recording.calls == [
        (
            "page.click",
            PageClickParams.model_validate({
                "page_id": "page-1",
                "x": 10,
                "y": 20,
                "options": {"button": "right", "click_count": 2},
            }),
            PageVoidResult,
        ),
        (
            "page.hover",
            PageHoverParams(page_id="page-1", x=30, y=40),
            PageVoidResult,
        ),
        (
            "page.scroll",
            PageScrollParams(
                page_id="page-1",
                x=50,
                y=60,
                delta_x=-25,
                delta_y=400,
            ),
            PageVoidResult,
        ),
        (
            "page.drag_and_drop",
            PageDragAndDropParams.model_validate({
                "page_id": "page-1",
                "from_x": 1,
                "from_y": 2,
                "to_x": 3,
                "to_y": 4,
                "options": {
                    "button": "left",
                    "steps": 5,
                    "delay": 10,
                    "route": [
                        {"x": 1, "y": 2},
                        {"x": 2, "y": 5},
                        {"x": 3, "y": 4},
                    ],
                },
            }),
            PageVoidResult,
        ),
    ]


def test_page_locator_keeps_the_page_identifier_internal() -> None:
    recording = RecordingRPCClient()
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))

    locator = page.locator("a.more-info")

    assert locator.page_id == "page-1"
    assert locator.selector == "a.more-info"


def test_page_does_not_expose_stagehand_ai_methods() -> None:
    page = Page(cast(RPCClient, RecordingRPCClient()), PageRef(page_id="page-1"))

    assert not hasattr(page, "act")
    assert not hasattr(page, "observe")
    assert not hasattr(page, "extract")


@pytest.mark.asyncio
async def test_page_evaluate_returns_json_or_a_requested_typed_result() -> None:
    recording = RecordingRPCClient({
        "page.evaluate": PageEvaluateResult.model_validate({"value": {"answer": True}})
    })
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))

    raw = await page.evaluate("({ answer: true })")
    typed = await page.evaluate("({ answer: true })", result_type=EvaluationResult)

    assert raw == {"answer": True}
    assert typed == EvaluationResult(answer=True)


@pytest.mark.asyncio
async def test_page_wraps_callable_webmcp_tools_and_invocations_with_owned_identity() -> None:
    wire_result = WireWebMCPToolResponse.model_validate({
        "invocation_id": "invocation-1",
        "status": WireWebMCPInvocationStatus.completed,
        "output": {"resultValue": "done"},
    })
    recording = RecordingRPCClient({
        "page.webmcp_tools": {
            "tools": [
                {
                    "name": "search",
                    "description": "Search this site",
                    "input_schema": {
                        "type": "object",
                        "properties": {"searchQuery": {"type": "string"}},
                    },
                    "output_schema": {
                        "type": "object",
                        "properties": {"resultCount": {"type": "number"}},
                    },
                    "annotations": {"read_only": True},
                    "frame_id": "frame-1",
                    "backend_node_id": 42,
                }
            ]
        },
        "page.webmcp_invoke_tool": {
            "invocation_id": "invocation-1",
            "tool_name": "search",
            "frame_id": "frame-1",
            "input": {"searchQuery": "Stagehand"},
        },
        "page.webmcp_invocation_result": TimeoutError(
            "RPC request timed out: page.webmcp_invocation_result"
        ),
        "page.webmcp_cancel_invocation": {"ok": True},
    })
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))

    tools = await page.tools(timeout=250)
    tool = tools[0]
    assert isinstance(tool, WebMCPTool)
    assert tool.tool_id is None
    assert tool.name == "search"
    assert tool.description == "Search this site"
    assert tool.input_schema == {
        "type": "object",
        "properties": {"searchQuery": {"type": "string"}},
    }
    assert tool.output_schema == {
        "type": "object",
        "properties": {"resultCount": {"type": "number"}},
    }
    assert tool.annotations is not None
    assert tool.annotations.read_only is True
    assert tool.frame_id == "frame-1"
    assert tool.backend_node_id == 42

    invocation = await tool.invoke(input={"searchQuery": "Stagehand"})
    assert isinstance(invocation, WebMCPInvocation)
    assert invocation.invocation_id == "invocation-1"
    assert invocation.tool_name == "search"
    assert invocation.frame_id == "frame-1"
    assert invocation.input == {"searchQuery": "Stagehand"}
    await tool.invoke()

    with pytest.raises(TimeoutError, match="RPC request timed out"):
        await invocation.result(timeout=1)
    recording.responses["page.webmcp_invocation_result"] = wire_result
    result = await invocation.result(timeout=5_000)
    assert isinstance(result, WebMCPToolResponse)
    assert result.invocation_id == "invocation-1"
    assert result.status == "Completed"
    assert result.output == {"resultValue": "done"}
    assert await invocation.result(timeout=1) is result
    await invocation.cancel()

    assert recording.calls == [
        (
            "page.webmcp_tools",
            PageWebMCPToolsParams(
                page_id="page-1",
                include_tool_ids=True,
                options=WebMCPToolsOptions(timeout=250),
            ),
            PageWebMCPToolsResult,
        ),
        (
            "page.webmcp_invoke_tool",
            PageWebMCPInvokeToolParams.model_validate({
                "page_id": "page-1",
                "frame_id": "frame-1",
                "tool_name": "search",
                "input": {"searchQuery": "Stagehand"},
            }),
            WebMCPInvocationDescriptor,
        ),
        (
            "page.webmcp_invoke_tool",
            PageWebMCPInvokeToolParams(
                page_id="page-1",
                frame_id="frame-1",
                tool_name="search",
                input={},
            ),
            WebMCPInvocationDescriptor,
        ),
        (
            "page.webmcp_invocation_result",
            PageWebMCPInvocationResultParams(
                page_id="page-1",
                invocation_id="invocation-1",
                options=WebMCPResultOptions(timeout=1),
            ),
            WireWebMCPToolResponse,
        ),
        (
            "page.webmcp_invocation_result",
            PageWebMCPInvocationResultParams(
                page_id="page-1",
                invocation_id="invocation-1",
                options=WebMCPResultOptions(timeout=5_000),
            ),
            WireWebMCPToolResponse,
        ),
        (
            "page.webmcp_cancel_invocation",
            PageWebMCPCancelInvocationParams(
                page_id="page-1",
                invocation_id="invocation-1",
            ),
            PageVoidResult,
        ),
    ]


def test_optional_page_arguments_are_keyword_only() -> None:
    offenders: list[str] = []

    for name in dir(Page):
        if name.startswith("_"):
            continue
        attribute = inspect.getattr_static(Page, name)
        if not (inspect.isfunction(attribute) or inspect.iscoroutinefunction(attribute)):
            continue
        for parameter in inspect.signature(attribute).parameters.values():
            if (
                parameter.kind is inspect.Parameter.POSITIONAL_OR_KEYWORD
                and parameter.default is not inspect.Parameter.empty
            ):
                offenders.append(f"Page.{name}({parameter.name}=...)")

    assert offenders == []


@pytest.mark.parametrize("timeout", [None, 0, 5_000])
async def test_snapshot_forwards_timeout(timeout: float | None) -> None:
    snapshot = SnapshotResult(formatted_tree="root", xpath_map={}, url_map={})
    recording = RecordingRPCClient({"page.snapshot": snapshot})
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    assert await page.snapshot(timeout=timeout) == snapshot
    method, params, result_model = recording.calls[0]
    expected: dict[str, object] = {"page_id": "page-1"}
    if timeout is not None:
        expected["options"] = {"timeout": timeout}
    assert method == "page.snapshot"
    assert params.model_dump(exclude_unset=True) == expected
    assert result_model is SnapshotResult


@pytest.mark.parametrize("timeout", [-1, float("inf"), float("nan")])
async def test_snapshot_rejects_invalid_timeout_before_sending(timeout: float) -> None:
    recording = RecordingRPCClient()
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    with pytest.raises(ValidationError):
        await page.snapshot(timeout=timeout)
    assert not recording.calls


@pytest.mark.asyncio
async def test_on_response_delivers_response_objects_and_filters_subscription_ids() -> None:
    recording = RecordingRPCClient({
        "page.on": {"ok": True},
        "page.off": {"ok": True},
        "response.body": {"body": "eyJvayI6dHJ1ZX0=", "base64_encoded": True},
        "request.post_data": {"post_data": "eyJxdWVyeSI6IngifQ=="},
        "response.request": {
            "request": {
                "request_id": "request-2",
                "url": "https://example.test/api",
                "method": "POST",
                "headers": {"content-type": "application/json"},
                "has_post_data": True,
                "resource_type": "fetch",
                "is_navigation_request": False,
                "frame_id": "child-frame",
            }
        },
    })
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    received: list[Response] = []
    subscription = await page.on_response(received.append)
    params = recording.calls[0][1]
    assert isinstance(params, PageOnParams)
    assert params.event.value == "response"
    _, raw_listener = recording.notifications["page.event"]
    listener = cast(Callable[[PageEventNotification], Awaitable[None]], raw_listener)
    payload = {
        "event": "response",
        "subscription_id": params.subscription_id,
        "page_id": "page-1",
        "session_id": "child",
        "target_id": "child",
        "response": {
            "response_id": "response-1",
            "url": "https://example.test/api",
            "status": 200,
            "status_text": "OK",
            "headers": {},
            "from_service_worker": False,
        },
    }
    await listener(PageEventNotification.model_validate({**payload, "subscription_id": "other"}))
    assert received == []
    await listener(PageEventNotification.model_validate(payload))
    assert len(received) == 1
    assert isinstance(received[0], Response)
    assert received[0].status == 200
    assert await received[0].json() == {"ok": True}
    request = await received[0].request()
    assert request is not None
    assert request.url == received[0].url
    assert request.method == "POST"
    assert await request.post_data_json() == {"query": "x"}
    assert request.frame_id == "child-frame"
    await subscription.unsubscribe()
    assert "page.event" not in recording.notifications


@pytest.mark.asyncio
async def test_on_request_delivers_request_objects_and_filters_subscription_ids() -> None:
    recording = RecordingRPCClient({
        "page.on": {"ok": True},
        "page.off": {"ok": True},
        "request.post_data": {"post_data": "eyJxdWVyeSI6IngifQ=="},
    })
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    received: list[Request] = []
    subscription = await page.on_request(received.append)
    params = recording.calls[0][1]
    assert isinstance(params, PageOnParams)
    assert params.event.value == "request"
    _, raw_listener = recording.notifications["page.event"]
    listener = cast(Callable[[PageEventNotification], Awaitable[None]], raw_listener)
    payload = {
        "event": "request",
        "subscription_id": params.subscription_id,
        "page_id": "page-1",
        "session_id": "child",
        "target_id": "child",
        "request": {
            "request_id": "request-1",
            "url": "https://example.test/api",
            "method": "POST",
            "headers": {"content-type": "application/json"},
            "has_post_data": True,
            "resource_type": "fetch",
            "is_navigation_request": False,
            "frame_id": "child-frame",
        },
    }
    await listener(PageEventNotification.model_validate({**payload, "subscription_id": "other"}))
    assert received == []
    await listener(PageEventNotification.model_validate(payload))
    assert len(received) == 1
    request = received[0]
    assert isinstance(request, Request)
    assert request.url == "https://example.test/api"
    assert request.method == "POST"
    assert request.resource_type == "fetch"
    assert request.is_navigation_request is False
    assert request.frame_id == "child-frame"
    assert len(recording.calls) == 1
    assert await request.post_data_json() == {"query": "x"}
    method, post_data_params, _ = recording.calls[1]
    assert (method, post_data_params) == (
        "request.post_data",
        RequestIdParams(request_id="request-1"),
    )
    await subscription.unsubscribe()
    assert "page.event" not in recording.notifications


@pytest.mark.asyncio
async def test_on_request_explains_older_runtimes_and_keeps_other_failures() -> None:
    older_runtime = RPCError(
        _JSONRPCError(
            code=-32602,
            message="x" * 80_000,
            data={
                "name": "ZodError",
                "issues": [
                    {
                        "code": "invalid_union",
                        "errors": [
                            [{"code": "invalid_value", "path": ["method"]}],
                            [{"code": "invalid_value", "path": ["params", "event"]}],
                        ],
                    }
                ],
            },
        )
    )
    recording = RecordingRPCClient({"page.on": older_runtime, "page.off": {"ok": True}})
    page = Page(cast(RPCClient, recording), PageRef(page_id="page-1"))
    with pytest.raises(RuntimeError) as raised:
        await page.on_request(lambda _: None)
    assert str(raised.value) == (
        "page.on_request() is unavailable because the connected Stagehand extension "
        "is older than this SDK"
    )
    assert raised.value.__cause__ is None
    assert raised.value.__suppress_context__ is True
    assert [method for method, _, _ in recording.calls] == ["page.on", "page.off"]

    for unrelated in (
        RPCError(
            _JSONRPCError(
                code=-32602, message="bad page", data={"issues": [{"path": ["params", "page_id"]}]}
            )
        ),
        RPCError(_JSONRPCError(code=-32603, message="internal")),
    ):
        other = RecordingRPCClient({"page.on": unrelated, "page.off": {"ok": True}})
        with pytest.raises(RPCError) as kept:
            await Page(cast(RPCClient, other), PageRef(page_id="page-1")).on_request(lambda _: None)
        assert kept.value is unrelated
