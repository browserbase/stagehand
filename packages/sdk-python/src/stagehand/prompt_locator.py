from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Literal

from ._generated.models import (
    LocatorChain,
    LocatorClickPosition,
    MouseButton,
    PromptLocatorDescriptor,
    PromptLocatorQuery,
)
from ._locator_actions import LocatorActions
from .file_upload import FileInput
from .rpc_client import RPCClient


class PromptLocator:
    def __init__(
        self,
        rpc_client: RPCClient,
        *,
        page_id: str,
        prompt: str,
        prefix: LocatorChain | None = None,
    ) -> None:
        query = PromptLocatorQuery.model_validate({
            "value": prompt,
            **({"prefix": prefix} if prefix is not None else {}),
        })
        descriptor = PromptLocatorDescriptor.model_validate({"page_id": page_id, "prompt": query})
        self._actions = LocatorActions(rpc_client, lambda: descriptor)

    async def click(
        self,
        *,
        button: MouseButton | Literal["left", "right", "middle"] | None = None,
        click_count: int | None = None,
        position: LocatorClickPosition | Mapping[str, float] | None = None,
        timeout: float | None = None,
    ) -> None:
        return await self._actions.click(
            button=button, click_count=click_count, position=position, timeout=timeout
        )

    async def hover(self, *, timeout: float | None = None) -> None:
        return await self._actions.hover(timeout=timeout)

    async def fill(self, value: str, *, timeout: float | None = None) -> None:
        return await self._actions.fill(value, timeout=timeout)

    async def scroll_to(self, percent: float | str, *, timeout: float | None = None) -> None:
        return await self._actions.scroll_to(percent, timeout=timeout)

    async def send_click_event(
        self,
        *,
        bubbles: bool | None = None,
        cancelable: bool | None = None,
        composed: bool | None = None,
        detail: float | None = None,
        timeout: float | None = None,
    ) -> None:
        return await self._actions.send_click_event(
            bubbles=bubbles,
            cancelable=cancelable,
            composed=composed,
            detail=detail,
            timeout=timeout,
        )

    async def type(
        self, text: str, *, delay: float | None = None, timeout: float | None = None
    ) -> None:
        return await self._actions.type(text, delay=delay, timeout=timeout)

    async def select_option(
        self, values: str | Sequence[str], *, timeout: float | None = None
    ) -> list[str]:
        return await self._actions.select_option(values, timeout=timeout)

    async def set_input_files(
        self,
        files: FileInput | Sequence[FileInput],
        *,
        timeout: float | None = None,
    ) -> None:
        return await self._actions.set_input_files(files, timeout=timeout)
