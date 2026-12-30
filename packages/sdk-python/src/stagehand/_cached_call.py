from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Generic, TypeVar

T = TypeVar("T")


class CachedCall(Generic[T]):
    """Runs an async call at most once at a time and shares its result.

    A call that fails or is cancelled is forgotten as soon as it settles, even
    when no caller is still awaiting it, so the next caller retries.
    """

    def __init__(self, call: Callable[[], Awaitable[T]]) -> None:
        self._call = call
        self._future: asyncio.Future[T] | None = None

    async def __call__(self) -> T:
        if self._future is None:
            future = asyncio.ensure_future(self._call())
            future.add_done_callback(self._forget_failure)
            self._future = future
        return await asyncio.shield(self._future)

    def _forget_failure(self, future: asyncio.Future[T]) -> None:
        if future.cancelled() or future.exception() is not None:
            if self._future is future:
                self._future = None
