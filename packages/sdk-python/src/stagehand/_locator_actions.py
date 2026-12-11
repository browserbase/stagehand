from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Literal

from pydantic import BaseModel

from ._generated.models import (
    LocatorClickOptions,
    LocatorClickParams,
    LocatorClickPosition,
    LocatorClickResult,
    LocatorFillParams,
    LocatorFillResult,
    LocatorHoverParams,
    LocatorHoverResult,
    LocatorScrollToParams,
    LocatorScrollToResult,
    LocatorSelectOptionParams,
    LocatorSelectOptionResult,
    LocatorSendClickEventOptions,
    LocatorSendClickEventParams,
    LocatorSendClickEventResult,
    LocatorSetInputFilesParams,
    LocatorSetInputFilesResult,
    LocatorTypeOptions,
    LocatorTypeParams,
    LocatorTypeResult,
    MouseButton,
)
from .file_upload import FileInput, normalize_file_input
from .rpc_client import RPCClient


class LocatorActions:
    def __init__(self, rpc_client: RPCClient, descriptor: Callable[[], BaseModel]) -> None:
        self._rpc_client = rpc_client
        self._get_descriptor = descriptor

    @property
    def descriptor(self) -> BaseModel:
        return self._get_descriptor()

    async def click(
        self,
        *,
        button: MouseButton | Literal["left", "right", "middle"] | None = None,
        click_count: int | None = None,
        position: LocatorClickPosition | Mapping[str, float] | None = None,
        timeout: float | None = None,
    ) -> None:
        values = self._params(timeout)
        options = LocatorClickOptions.model_validate({
            name: value
            for name, value in (
                ("button", button),
                ("click_count", click_count),
                ("position", position),
                ("timeout", timeout),
            )
            if value is not None
        })
        if options.model_fields_set:
            values["options"] = options
        await self._rpc_client.send(
            "locator.click",
            LocatorClickParams.model_validate(values),
            LocatorClickResult,
        )

    async def hover(self, *, timeout: float | None = None) -> None:
        await self._rpc_client.send(
            "locator.hover",
            LocatorHoverParams.model_validate(self._params(timeout)),
            LocatorHoverResult,
        )

    async def fill(self, value: str, *, timeout: float | None = None) -> None:
        await self._rpc_client.send(
            "locator.fill",
            LocatorFillParams.model_validate({
                **self._params(timeout),
                "value": value,
            }),
            LocatorFillResult,
        )

    async def scroll_to(self, percent: float | str, *, timeout: float | None = None) -> None:
        await self._rpc_client.send(
            "locator.scroll_to",
            LocatorScrollToParams.model_validate({
                **self._params(timeout),
                "percent": percent,
            }),
            LocatorScrollToResult,
        )

    async def send_click_event(
        self,
        *,
        bubbles: bool | None = None,
        cancelable: bool | None = None,
        composed: bool | None = None,
        detail: float | None = None,
        timeout: float | None = None,
    ) -> None:
        values = self._params(timeout)
        options = LocatorSendClickEventOptions.model_validate({
            name: value
            for name, value in (
                ("bubbles", bubbles),
                ("cancelable", cancelable),
                ("composed", composed),
                ("detail", detail),
                ("timeout", timeout),
            )
            if value is not None
        })
        if options.model_fields_set:
            values["options"] = options
        await self._rpc_client.send(
            "locator.send_click_event",
            LocatorSendClickEventParams.model_validate(values),
            LocatorSendClickEventResult,
        )

    async def type(
        self, text: str, *, delay: float | None = None, timeout: float | None = None
    ) -> None:
        values = {**self._params(timeout), "text": text}
        options = LocatorTypeOptions.model_validate({
            name: value
            for name, value in (("delay", delay), ("timeout", timeout))
            if value is not None
        })
        if options.model_fields_set:
            values["options"] = options
        await self._rpc_client.send(
            "locator.type",
            LocatorTypeParams.model_validate(values),
            LocatorTypeResult,
        )

    async def select_option(
        self, values: str | Sequence[str], *, timeout: float | None = None
    ) -> list[str]:
        return await self._rpc_client.send(
            "locator.select_option",
            LocatorSelectOptionParams.model_validate({
                **self._params(timeout),
                "values": list(values) if not isinstance(values, str) else values,
            }),
            LocatorSelectOptionResult,
        )

    async def set_input_files(
        self,
        files: FileInput | Sequence[FileInput],
        *,
        timeout: float | None = None,
    ) -> None:
        await self._rpc_client.send(
            "locator.set_input_files",
            LocatorSetInputFilesParams.model_validate({
                **self._params(timeout),
                "files": normalize_file_input(files),
            }),
            LocatorSetInputFilesResult,
        )

    def _params(self, timeout: float | None) -> dict[str, object]:
        values: dict[str, object] = self.descriptor.model_dump(
            exclude_none=True, exclude_unset=True
        )
        if timeout is not None:
            values["options"] = {"timeout": timeout}
        return values
