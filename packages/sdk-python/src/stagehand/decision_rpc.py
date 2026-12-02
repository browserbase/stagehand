from __future__ import annotations

import asyncio
import inspect
from collections.abc import Callable
from dataclasses import dataclass

from ._generated.models import (
    DecisionAnsweredResult,
    DecisionCancelParams,
    DecisionChooseParams,
    DecisionChooseResult,
)
from .decision import DecisionChooseCallback, DecisionChooseInput, DecisionContext
from .rpc_client import RPCClient, RPCRequestContext


@dataclass
class _PendingDecision:
    task: asyncio.Task[DecisionChooseResult]
    stopped: asyncio.Future[None]
    error: Exception | None = None

    def cancel(self, error: Exception) -> None:
        if self.error is None:
            self.error = error
            if not self.stopped.done():
                self.stopped.set_result(None)
            self.task.cancel()


def _observe_result(task: asyncio.Task[DecisionChooseResult]) -> None:
    # Providers may suppress cancellation & finish after the request has been abandoned.
    if not task.cancelled():
        task.exception()


def register_decision_handler(
    client: RPCClient,
    choose: DecisionChooseCallback,
) -> Callable[[], None]:
    pending: dict[int, _PendingDecision] = {}
    disposed = False

    async def handle(
        params: DecisionChooseParams, context: RPCRequestContext
    ) -> DecisionChooseResult:
        if disposed:
            raise RuntimeError("Decision handler removed")
        if context.request_id in pending:
            raise RuntimeError("Decision request ID is already in use")
        ids = {choice.id for choice in params.choices}
        loop = asyncio.get_running_loop()
        deadline = (
            float("inf") if params.timeout_ms is None else loop.time() + params.timeout_ms / 1000
        )
        callback_context = DecisionContext(context.request_id, deadline)
        if callback_context.remaining_ms() == 0:
            raise TimeoutError("Decision timed out")

        async def invoke() -> DecisionChooseResult:
            if callback_context.remaining_ms() == 0:
                raise TimeoutError("Decision timed out")
            result = choose(
                DecisionChooseInput(params.input, params.instructions, tuple(params.choices)),
                callback_context,
            )
            if inspect.isawaitable(result):
                result = await result
            return DecisionChooseResult.model_validate(
                result.model_dump(mode="json", exclude_unset=True)
            )

        request = _PendingDecision(asyncio.create_task(invoke()), loop.create_future())
        request.task.add_done_callback(_observe_result)
        pending[context.request_id] = request
        timer = (
            None
            if params.timeout_ms is None
            else loop.call_at(deadline, request.cancel, TimeoutError("Decision timed out"))
        )
        try:
            await asyncio.wait((request.task, request.stopped), return_when=asyncio.FIRST_COMPLETED)
            if request.error is not None:
                raise request.error
            if callback_context.remaining_ms() == 0:
                raise TimeoutError("Decision timed out")
            if request.task.cancelled():
                raise RuntimeError("Decision callback was cancelled")
            validated = request.task.result()
            if isinstance(validated.root, DecisionAnsweredResult) and validated.root.id not in ids:
                raise ValueError("Answered ID must belong to the supplied choices")
            return validated
        finally:
            if timer is not None:
                timer.cancel()
            pending.pop(context.request_id, None)
            if not request.stopped.done():
                request.stopped.cancel()
            if not request.task.done() and not request.task.cancelling():
                request.task.cancel()

    def cancel(params: DecisionCancelParams) -> None:
        request = pending.get(params.request_id.root)
        if request is not None:
            request.cancel(
                TimeoutError("Decision timed out")
                if params.reason.value == "timeout"
                else RuntimeError("Decision cancelled")
            )

    remove_request = client.on_request_with_context(
        "decision.choose", DecisionChooseParams, DecisionChooseResult, handle
    )
    try:
        remove_cancellation = register_decision_cancellation(client, cancel)
    except Exception:
        remove_request()
        raise

    def dispose() -> None:
        nonlocal disposed
        if disposed:
            return
        disposed = True
        remove_request()
        remove_cancellation()
        remove_close()
        for request in pending.values():
            request.cancel(RuntimeError("Decision handler removed"))

    async def closed() -> None:
        dispose()

    try:
        remove_close = client.on_close(closed)
    except Exception:
        remove_request()
        remove_cancellation()
        raise
    return dispose


def register_decision_cancellation(
    client: RPCClient,
    cancel: Callable[[DecisionCancelParams], None],
) -> Callable[[], None]:
    return client.on_notification("decision.cancel", DecisionCancelParams, cancel)
