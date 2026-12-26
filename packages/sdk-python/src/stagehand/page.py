from __future__ import annotations

import asyncio
import base64
import builtins
import inspect
import json
from collections.abc import Awaitable, Callable, Mapping, Sequence
from pathlib import Path
from typing import Literal, TypeVar, cast, overload
from uuid import uuid4

from pydantic import JsonValue, TypeAdapter

from ._generated.input_types import (
    AriaRole,
    PageDragAndDropRoutePoint,
    PageEventName,
    PagePDFMargin,
    PageScreenshotClip,
    PageSubscriptionEventName,
)
from ._generated.models import (
    Animations,
    Caret,
    LoadState,
    MouseButton,
    PageAddInitScriptParams,
    PageCDPEvent,
    PageCDPEventNotification,
    PageClickOptions,
    PageClickParams,
    PageCloseResult,
    PageDragAndDropOptions,
    PageDragAndDropParams,
    PageEvaluateParams,
    PageEvaluateResult,
    PageEventNotification,
    PageGoBackParams,
    PageGoForwardParams,
    PageGotoParams,
    PageHoverParams,
    PageIdParams,
    PageKeyPressOptions,
    PageKeyPressParams,
    PageNavigationOptions,
    PageNavigationResult,
    PageOffParams,
    PageOnParams,
    PagePDFOptions,
    PagePDFParams,
    PagePDFResult,
    PageRef,
    PageReloadOptions,
    PageReloadParams,
    PageRequestNotification,
    PageResponseNotification,
    PageScreenshotOptions,
    PageScreenshotParams,
    PageScreenshotResult,
    PageScrollParams,
    PageSetExtraHTTPHeadersParams,
    PageSetViewportSizeOptions,
    PageSetViewportSizeParams,
    PageSnapshotOptions,
    PageSnapshotParams,
    PageTitleResult,
    PageToolsAddedNotification,
    PageToolsRemovedNotification,
    PageTypeOptions,
    PageTypeParams,
    PageUrlResult,
    PageVoidResult,
    PageWaitForFunctionOptions,
    PageWaitForFunctionParams,
    PageWaitForFunctionResult,
    PageWaitForLoadStateParams,
    PageWaitForSelectorOptions,
    PageWaitForSelectorParams,
    PageWaitForSelectorResult,
    PageWaitForTimeoutParams,
    PageWebMCPToolsParams,
    PageWebMCPToolsResult,
    Scale,
    SnapshotResult,
    State,
    WebMCPToolIdentity,
    WebMCPToolsOptions,
)
from ._generated.models import (
    Type as ScreenshotType,
)
from ._locator_selectors import role_query_step
from ._runtime_errors import is_older_runtime_rejection, older_runtime_error
from .locator import Locator
from .prompt_locator import PromptLocator
from .request import Request
from .response import Response
from .rpc_client import RPCClient, RPCError
from .webmcp import WebMCPTool

EvaluateResult = TypeVar("EvaluateResult")
PageEventListener = Callable[[PageCDPEvent], object | Awaitable[object]]
ConsoleListener = PageEventListener
RequestListener = Callable[[Request], object | Awaitable[object]]
ResponseListener = Callable[[Response], object | Awaitable[object]]
ToolsAddedListener = Callable[[list[WebMCPTool]], object | Awaitable[object]]
ToolsRemovedListener = Callable[[list[WebMCPToolIdentity]], object | Awaitable[object]]
NotificationT = TypeVar("NotificationT", PageCDPEventNotification, PageEventNotification)

_UNSET_ARG = object()


class CDPSubscription:
    def __init__(
        self,
        rpc_client: RPCClient,
        subscription_id: str,
        remove_local_listener: Callable[[], None],
        on_disposed: Callable[[], None],
    ) -> None:
        self._rpc_client = rpc_client
        self._subscription_id = subscription_id
        self._remove_local_listener = remove_local_listener
        self._on_disposed = on_disposed
        self._unsubscribe_task: asyncio.Task[None] | None = None
        self._observed_unsubscribe_tasks: set[asyncio.Task[None]] = set()

    async def unsubscribe(self) -> None:
        task = self._unsubscribe_task
        if task is None:

            async def run() -> None:
                await self._unsubscribe_once()

            task = asyncio.create_task(run())
            self._unsubscribe_task = task
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            self._observe_unsubscribe_after_cancellation(task)
            raise
        except BaseException:
            if self._unsubscribe_task is task:
                self._unsubscribe_task = None
            raise

    async def _unsubscribe_once(self) -> None:
        await self._rpc_client.send(
            "page.off",
            PageOffParams(subscription_id=self._subscription_id),
            PageVoidResult,
        )
        self._remove_local_listener()
        self._on_disposed()

    def _observe_unsubscribe_after_cancellation(self, task: asyncio.Task[None]) -> None:
        if task in self._observed_unsubscribe_tasks:
            return
        self._observed_unsubscribe_tasks.add(task)
        loop = asyncio.get_running_loop()

        def report_failure(completed: asyncio.Task[None]) -> None:
            self._observed_unsubscribe_tasks.discard(completed)
            if completed.cancelled():
                if self._unsubscribe_task is completed:
                    self._unsubscribe_task = None
                return
            error = completed.exception()
            if error is None:
                return
            if self._unsubscribe_task is completed:
                self._unsubscribe_task = None
            loop.call_exception_handler({
                "message": "Stagehand page event unsubscribe failed after caller cancellation",
                "exception": error,
            })

        task.add_done_callback(report_failure)


class Page:
    def __init__(self, rpc_client: RPCClient, ref: PageRef) -> None:
        self._rpc_client = rpc_client
        self._ref = ref
        self._event_subscriptions: set[CDPSubscription] = set()

    @property
    def page_id(self) -> str:
        return self._ref.page_id

    @property
    def ref(self) -> PageRef:
        return self._ref

    async def goto(
        self,
        url: str,
        *,
        wait_until: LoadState | Literal["load", "domcontentloaded", "networkidle"] | None = None,
        timeout: int | None = None,
    ) -> Response | None:
        options = {
            name: value
            for name, value in (("wait_until", wait_until), ("timeout", timeout))
            if value is not None
        }
        params = PageGotoParams.model_validate({
            "page_id": self.page_id,
            "url": url,
            **({"options": options} if options else {}),
        })
        result = await self._rpc_client.send("page.goto", params, PageNavigationResult)
        self._ref = result.page
        return Response(self._rpc_client, result.response) if result.response is not None else None

    async def reload(
        self,
        *,
        wait_until: LoadState | Literal["load", "domcontentloaded", "networkidle"] | None = None,
        timeout: int | None = None,
        ignore_cache: bool | None = None,
    ) -> Response | None:
        params = PageReloadParams(page_id=self.page_id)
        options = PageReloadOptions.model_validate({
            name: value
            for name, value in (
                ("wait_until", wait_until),
                ("timeout", timeout),
                ("ignore_cache", ignore_cache),
            )
            if value is not None
        })
        if options.model_fields_set:
            params.options = options
        result = await self._rpc_client.send("page.reload", params, PageNavigationResult)
        self._ref = result.page
        return Response(self._rpc_client, result.response) if result.response is not None else None

    async def go_back(
        self,
        *,
        wait_until: LoadState | Literal["load", "domcontentloaded", "networkidle"] | None = None,
        timeout: int | None = None,
    ) -> Response | None:
        params = PageGoBackParams(page_id=self.page_id)
        options = PageNavigationOptions.model_validate({
            name: value
            for name, value in (("wait_until", wait_until), ("timeout", timeout))
            if value is not None
        })
        if options.model_fields_set:
            params.options = options
        result = await self._rpc_client.send("page.go_back", params, PageNavigationResult)
        self._ref = result.page
        return Response(self._rpc_client, result.response) if result.response is not None else None

    async def go_forward(
        self,
        *,
        wait_until: LoadState | Literal["load", "domcontentloaded", "networkidle"] | None = None,
        timeout: int | None = None,
    ) -> Response | None:
        params = PageGoForwardParams(page_id=self.page_id)
        options = PageNavigationOptions.model_validate({
            name: value
            for name, value in (("wait_until", wait_until), ("timeout", timeout))
            if value is not None
        })
        if options.model_fields_set:
            params.options = options
        result = await self._rpc_client.send("page.go_forward", params, PageNavigationResult)
        self._ref = result.page
        return Response(self._rpc_client, result.response) if result.response is not None else None

    async def click(
        self,
        x: float,
        y: float,
        *,
        button: MouseButton | Literal["left", "right", "middle"] | None = None,
        click_count: int | None = None,
    ) -> None:
        params = PageClickParams(page_id=self.page_id, x=x, y=y)
        options = PageClickOptions.model_validate({
            name: value
            for name, value in (
                ("button", button),
                ("click_count", click_count),
            )
            if value is not None
        })
        if options.model_fields_set:
            params.options = options
        await self._rpc_client.send("page.click", params, PageVoidResult)

    async def hover(
        self,
        x: float,
        y: float,
    ) -> None:
        params = PageHoverParams(page_id=self.page_id, x=x, y=y)
        await self._rpc_client.send("page.hover", params, PageVoidResult)

    async def scroll(
        self,
        x: float,
        y: float,
        delta_x: float,
        delta_y: float,
    ) -> None:
        params = PageScrollParams(
            page_id=self.page_id,
            x=x,
            y=y,
            delta_x=delta_x,
            delta_y=delta_y,
        )
        await self._rpc_client.send("page.scroll", params, PageVoidResult)

    async def drag_and_drop(
        self,
        from_x: float,
        from_y: float,
        to_x: float,
        to_y: float,
        *,
        button: MouseButton | Literal["left", "right", "middle"] | None = None,
        steps: int | None = None,
        delay: float | None = None,
        route: Sequence[PageDragAndDropRoutePoint | Mapping[str, float]] | None = None,
    ) -> None:
        params = PageDragAndDropParams(
            page_id=self.page_id,
            from_x=from_x,
            from_y=from_y,
            to_x=to_x,
            to_y=to_y,
        )
        options = PageDragAndDropOptions.model_validate({
            name: value
            for name, value in (
                ("button", button),
                ("steps", steps),
                ("delay", delay),
                ("route", list(route) if route is not None else None),
            )
            if value is not None
        })
        if options.model_fields_set:
            params.options = options
        await self._rpc_client.send(
            "page.drag_and_drop",
            params,
            PageVoidResult,
        )

    async def type(
        self,
        text: str,
        *,
        delay: float | None = None,
        with_mistakes: bool | None = None,
    ) -> None:
        params = PageTypeParams(page_id=self.page_id, text=text)
        options = PageTypeOptions.model_validate({
            name: value
            for name, value in (("delay", delay), ("with_mistakes", with_mistakes))
            if value is not None
        })
        if options.model_fields_set:
            params.options = options
        await self._rpc_client.send("page.type", params, PageVoidResult)

    async def key_press(self, key: str, *, delay: float | None = None) -> None:
        params = PageKeyPressParams(page_id=self.page_id, key=key)
        if delay is not None:
            params.options = PageKeyPressOptions(delay=delay)
        await self._rpc_client.send("page.key_press", params, PageVoidResult)

    @overload
    async def evaluate(self, expression: str) -> JsonValue: ...

    @overload
    async def evaluate(
        self,
        expression: str,
        *,
        result_type: builtins.type[EvaluateResult],
    ) -> EvaluateResult: ...

    async def evaluate(
        self,
        expression: str,
        *,
        result_type: builtins.type[EvaluateResult] | None = None,
    ) -> JsonValue | EvaluateResult:
        result = await self._rpc_client.send(
            "page.evaluate",
            PageEvaluateParams(page_id=self.page_id, expression=expression),
            PageEvaluateResult,
        )
        value = None if result.value is None else result.value.model_dump()
        if result_type is None:
            return cast(JsonValue, value)
        return TypeAdapter(result_type).validate_python(value, strict=True)

    async def add_init_script(self, source: str | Path) -> None:
        if isinstance(source, Path):
            source_url = str(source).replace("\n", "")
            script = f"{source.read_text()}\n//# sourceURL={source_url}"
        else:
            script = source
        await self._rpc_client.send(
            "page.add_init_script",
            PageAddInitScriptParams(page_id=self.page_id, source=script),
            PageVoidResult,
        )

    async def on(
        self,
        event: PageEventName,
        listener: PageEventListener,
    ) -> CDPSubscription:
        """Deprecated: use on_console(listener) instead."""
        if event != "console":
            raise ValueError('page.on only supports "console" events')
        return await self.on_console(listener)

    async def on_console(self, listener: ConsoleListener) -> CDPSubscription:
        """Subscribe to console messages from this page and its page-owned sessions."""
        return await self._subscribe(
            "console",
            "page.cdp_event",
            PageCDPEventNotification,
            lambda notification: listener(notification.event),
        )

    async def on_request(self, listener: RequestListener) -> CDPSubscription:
        """Observe future requests from this page and its child frames, including redirect hops."""

        def deliver(notification: PageEventNotification) -> object | Awaitable[object]:
            if isinstance(notification.root, PageRequestNotification):
                return listener(Request(self._rpc_client, notification.root.request))
            return None

        try:
            return await self._subscribe("request", "page.event", PageEventNotification, deliver)
        except RPCError as error:
            if is_older_runtime_rejection(error, "event"):
                raise older_runtime_error("page.on_request()") from None
            raise

    async def on_response(self, listener: ResponseListener) -> CDPSubscription:
        """Observe future response headers; body methods wait for completion."""

        def deliver(notification: PageEventNotification) -> object | Awaitable[object]:
            if isinstance(notification.root, PageResponseNotification):
                return listener(Response(self._rpc_client, notification.root.response))
            return None

        return await self._subscribe("response", "page.event", PageEventNotification, deliver)

    async def on_tools_added(self, listener: ToolsAddedListener) -> CDPSubscription:
        def deliver(notification: PageEventNotification) -> object | Awaitable[object]:
            event = notification.root
            if isinstance(event, PageToolsAddedNotification):
                return listener([
                    WebMCPTool(self._rpc_client, self.page_id, tool) for tool in event.tools
                ])
            return None

        return await self._subscribe("toolsadded", "page.event", PageEventNotification, deliver)

    async def on_tools_removed(self, listener: ToolsRemovedListener) -> CDPSubscription:
        def deliver(notification: PageEventNotification) -> object | Awaitable[object]:
            if isinstance(notification.root, PageToolsRemovedNotification):
                return listener(notification.root.tools)
            return None

        return await self._subscribe("toolsremoved", "page.event", PageEventNotification, deliver)

    async def _subscribe(
        self,
        event: PageSubscriptionEventName,
        method: str,
        model: builtins.type[NotificationT],
        deliver: Callable[[NotificationT], object | Awaitable[object]],
    ) -> CDPSubscription:
        subscription_id = uuid4().hex

        async def notify(notification: NotificationT) -> None:
            payload = (
                notification.root
                if isinstance(notification, PageEventNotification)
                else notification
            )
            if payload.subscription_id != subscription_id:
                return
            try:
                result = deliver(notification)
                if inspect.isawaitable(result):
                    await result
            except Exception as error:
                asyncio.get_running_loop().call_exception_handler({
                    "message": "Stagehand page event listener failed",
                    "exception": error,
                })

        remove_notification_listener = self._rpc_client.on_notification(
            method,
            model,
            notify,
        )

        subscription: CDPSubscription
        subscription = CDPSubscription(
            self._rpc_client,
            subscription_id,
            remove_notification_listener,
            lambda: self._event_subscriptions.discard(subscription),
        )
        self._event_subscriptions.add(subscription)
        try:
            params = PageOnParams(
                page_id=self.page_id, subscription_id=subscription_id, event=event
            )
            if event in ("toolsadded", "toolsremoved"):
                params.include_tool_ids = True
            await self._rpc_client.send("page.on", params, PageVoidResult)
        except BaseException:
            remove_notification_listener()
            try:
                await subscription.unsubscribe()
            except Exception as error:
                asyncio.get_running_loop().call_exception_handler({
                    "message": "Failed to clean up unsuccessful page subscription",
                    "exception": error,
                })
            raise
        return subscription

    async def set_extra_http_headers(self, headers: Mapping[str, str]) -> None:
        await self._rpc_client.send(
            "page.set_extra_http_headers",
            PageSetExtraHTTPHeadersParams(page_id=self.page_id, headers=dict(headers)),
            PageVoidResult,
        )

    async def set_viewport_size(
        self,
        width: int,
        height: int,
        *,
        device_scale_factor: float | None = None,
        is_mobile: bool | None = None,
        has_touch: bool | None = None,
    ) -> None:
        params = PageSetViewportSizeParams(page_id=self.page_id, width=width, height=height)
        options = PageSetViewportSizeOptions.model_validate({
            name: value
            for name, value in (
                ("device_scale_factor", device_scale_factor),
                ("is_mobile", is_mobile),
                ("has_touch", has_touch),
            )
            if value is not None
        })
        if options.model_fields_set:
            params.options = options
        await self._rpc_client.send("page.set_viewport_size", params, PageVoidResult)

    async def wait_for_load_state(
        self,
        state: LoadState | Literal["load", "domcontentloaded", "networkidle"],
        *,
        timeout: int | None = None,
    ) -> None:
        params = PageWaitForLoadStateParams.model_validate({
            "page_id": self.page_id,
            "state": state,
        })
        if timeout is not None:
            params.timeout = timeout
        await self._rpc_client.send("page.wait_for_load_state", params, PageVoidResult)

    async def wait_for_timeout(self, ms: int) -> None:
        await self._rpc_client.send(
            "page.wait_for_timeout",
            PageWaitForTimeoutParams(page_id=self.page_id, ms=ms),
            PageVoidResult,
        )

    async def wait_for_function(
        self,
        expression: str,
        *,
        arg: JsonValue = cast(JsonValue, _UNSET_ARG),
        polling: Literal["raf"] | float | None = None,
        timeout: int | None = None,
    ) -> JsonValue:
        """Poll JavaScript in the page until it returns a truthy JSON value."""
        if arg is not _UNSET_ARG:
            try:
                serialized_arg = json.dumps(arg, allow_nan=False)
            except (TypeError, ValueError) as error:
                message = "page.wait_for_function: 'arg' must be JSON-serializable."
                raise TypeError(message) from error
            # Like Playwright, a function expression receives arg; other expressions ignore it.
            # The browser invokes the returned thunk once per poll. JSON.parse keeps own
            # "__proto__" keys that an object literal would treat as a prototype.
            parsed_arg = f"JSON.parse({json.dumps(serialized_arg)})"
            expression = (
                f'((value) => typeof value === "function" ? () => value({parsed_arg}) : value)'
                f"(({expression}))"
            )
        params = PageWaitForFunctionParams(page_id=self.page_id, expression=expression)
        options = PageWaitForFunctionOptions.model_validate({
            name: value
            for name, value in (("polling", polling), ("timeout", timeout))
            if value is not None
        })
        if options.model_fields_set:
            params.options = options
        result = await self._rpc_client.send(
            "page.wait_for_function",
            params,
            PageWaitForFunctionResult,
        )
        return None if result.value is None else cast(JsonValue, result.value.model_dump())

    async def wait_for_selector(
        self,
        selector: str,
        *,
        state: State | Literal["attached", "detached", "visible", "hidden"] | None = None,
        timeout: int | None = None,
        pierce_shadow: bool | None = None,
    ) -> bool:
        params = PageWaitForSelectorParams(page_id=self.page_id, selector=selector)
        options = PageWaitForSelectorOptions.model_validate({
            name: value
            for name, value in (
                ("state", state),
                ("timeout", timeout),
                ("pierce_shadow", pierce_shadow),
            )
            if value is not None
        })
        if options.model_fields_set:
            params.options = options
        result = await self._rpc_client.send(
            "page.wait_for_selector",
            params,
            PageWaitForSelectorResult,
        )
        return result.matched

    async def screenshot(
        self,
        *,
        animations: Animations | Literal["disabled", "allow"] | None = None,
        caret: Caret | Literal["hide", "initial"] | None = None,
        clip: PageScreenshotClip | None = None,
        full_page: bool | None = None,
        path: str | Path | None = None,
        mask: Sequence[Locator] | None = None,
        mask_color: str | None = None,
        omit_background: bool | None = None,
        quality: int | None = None,
        scale: Scale | Literal["css", "device"] | None = None,
        style: str | None = None,
        timeout: float | None = None,
        type: ScreenshotType | Literal["png", "jpeg"] | None = None,
    ) -> bytes:
        params = PageScreenshotParams(page_id=self.page_id)
        options = PageScreenshotOptions.model_validate({
            name: value
            for name, value in (
                ("animations", animations),
                ("caret", caret),
                ("clip", clip),
                ("full_page", full_page),
                (
                    "mask",
                    [locator.descriptor for locator in mask] if mask is not None else None,
                ),
                ("mask_color", mask_color),
                ("omit_background", omit_background),
                ("quality", quality),
                ("scale", scale),
                ("style", style),
                ("timeout", timeout),
                ("type", type),
            )
            if value is not None
        })
        if options.model_fields_set:
            params.options = options
        result = await self._rpc_client.send(
            "page.screenshot",
            params,
            PageScreenshotResult,
        )
        data = base64.b64decode(result.data, validate=True)
        if path is not None:
            Path(path).write_bytes(data)
        return data

    async def pdf(
        self,
        *,
        landscape: bool | None = None,
        display_header_footer: bool | None = None,
        print_background: bool | None = None,
        scale: float | None = None,
        width: float | None = None,
        height: float | None = None,
        margin: PagePDFMargin | None = None,
        page_ranges: str | None = None,
        header_template: str | None = None,
        footer_template: str | None = None,
        prefer_css_page_size: bool | None = None,
        tagged: bool | None = None,
        outline: bool | None = None,
        timeout: float | None = None,
        path: str | Path | None = None,
    ) -> bytes:
        params = PagePDFParams(page_id=self.page_id)
        options = PagePDFOptions.model_validate({
            name: value
            for name, value in (
                ("landscape", landscape),
                ("display_header_footer", display_header_footer),
                ("print_background", print_background),
                ("scale", scale),
                ("width", width),
                ("height", height),
                ("margin", margin),
                ("page_ranges", page_ranges),
                ("header_template", header_template),
                ("footer_template", footer_template),
                ("prefer_css_page_size", prefer_css_page_size),
                ("tagged", tagged),
                ("outline", outline),
                ("timeout", timeout),
            )
            if value is not None
        })
        if options.model_fields_set:
            params.options = options
        result = await self._rpc_client.send("page.pdf", params, PagePDFResult)
        data = base64.b64decode(result.data, validate=True)
        if path is not None:
            Path(path).write_bytes(data)
        return data

    async def snapshot(
        self, *, include_iframes: bool | None = None, timeout: float | None = None
    ) -> SnapshotResult:
        params = PageSnapshotParams(page_id=self.page_id)
        options = PageSnapshotOptions.model_validate({
            key: value
            for key, value in {"include_iframes": include_iframes, "timeout": timeout}.items()
            if value is not None
        })
        if options.model_fields_set:
            params.options = options
        return await self._rpc_client.send("page.snapshot", params, SnapshotResult)

    async def tools(self, *, timeout: float | None = None) -> list[WebMCPTool]:
        params = PageWebMCPToolsParams(page_id=self.page_id, include_tool_ids=True)
        if timeout is not None:
            params.options = WebMCPToolsOptions(timeout=timeout)
        result = await self._rpc_client.send(
            "page.webmcp_tools",
            params,
            PageWebMCPToolsResult,
        )
        return [WebMCPTool(self._rpc_client, self.page_id, tool) for tool in result.tools]

    async def url(self) -> str:
        return await self._rpc_client.send(
            "page.url",
            PageIdParams(page_id=self.page_id),
            PageUrlResult,
        )

    async def title(self) -> str:
        return await self._rpc_client.send(
            "page.title",
            PageIdParams(page_id=self.page_id),
            PageTitleResult,
        )

    async def close(self) -> None:
        if self._event_subscriptions:
            await asyncio.gather(
                *(subscription.unsubscribe() for subscription in self._event_subscriptions),
                return_exceptions=True,
            )
        await self._rpc_client.send(
            "page.close",
            PageIdParams(page_id=self.page_id),
            PageCloseResult,
        )

    def locator(self, selector: str) -> Locator:
        return Locator(self._rpc_client, page_id=self.page_id, selector=selector)

    def get_by_prompt(self, prompt: str) -> PromptLocator:
        return PromptLocator(self._rpc_client, page_id=self.page_id, prompt=prompt)

    def get_by_text(self, text: str, *, exact: bool = False) -> Locator:
        return Locator._from_text(self._rpc_client, self.page_id, text, exact)

    def get_by_role(
        self,
        role: AriaRole,
        *,
        name: str | None = None,
        exact: bool = False,
        checked: bool | Literal["mixed"] | None = None,
        pressed: bool | Literal["mixed"] | None = None,
        selected: bool | None = None,
        expanded: bool | None = None,
        disabled: bool | None = None,
        level: int | None = None,
    ) -> Locator:
        return Locator._from_query(
            self._rpc_client,
            self.page_id,
            role_query_step(
                role,
                name=name,
                exact=exact,
                checked=checked,
                pressed=pressed,
                selected=selected,
                expanded=expanded,
                disabled=disabled,
                level=level,
            ),
        )
