from __future__ import annotations

import asyncio
import inspect
import logging
import math
import sys
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass

from pydantic import BaseModel

from ._generated.models import (
    DecisionCancelParams,
    DecisionChoiceAnswer,
    DecisionChoiceQuestion,
    DecisionRefusalAnswer,
    DecisionRequestParams,
    DecisionRequestResult,
)
from .decision import DecisionCallback, DecisionContext, DecisionRequest
from .rpc_client import RPCClient, RPCRequestContext

_LOGGER = logging.getLogger(__name__)


@dataclass
class _PendingDecision:
    task: asyncio.Task[DecisionRequestResult]
    stopped: asyncio.Future[None]
    error: Exception | None = None

    def cancel(self, error: Exception) -> None:
        if self.error is None:
            self.error = error
            if not self.stopped.done():
                self.stopped.set_result(None)
            self.task.cancel()


def _observe_result(task: asyncio.Task[DecisionRequestResult]) -> None:
    # Providers may suppress cancellation & finish after the request has been abandoned.
    if not task.cancelled():
        task.exception()


def register_decision_handler(
    client: RPCClient,
    decide: DecisionCallback,
) -> Callable[[], None]:
    pending: dict[int, _PendingDecision] = {}
    disposed = False

    async def handle(
        params: DecisionRequestParams, context: RPCRequestContext
    ) -> DecisionRequestResult:
        if disposed:
            raise RuntimeError("Decision handler removed")
        if context.request_id in pending:
            raise RuntimeError("Decision request ID is already in use")
        # Snapshot membership before application code can mutate the request models.
        questions = {
            question_id: (
                question.root.type,
                frozenset(question.root.criteria)
                if isinstance(question.root, DecisionChoiceQuestion)
                else frozenset(),
            )
            for question_id, question in params.questions.items()
        }
        loop = asyncio.get_running_loop()
        deadline = (
            float("inf")
            if params.remaining_timeout_ms is None
            else loop.time() + params.remaining_timeout_ms / 1000
        )
        callback_context = DecisionContext(context.request_id, deadline, loop.time)
        if callback_context.remaining_ms() == 0:
            raise TimeoutError("Decision timed out")

        async def invoke() -> DecisionRequestResult:
            if callback_context.remaining_ms() == 0:
                raise TimeoutError("Decision timed out")
            result = decide(
                DecisionRequest(
                    tuple(part.root for part in params.state),
                    {
                        question_id: question.root
                        for question_id, question in params.questions.items()
                    },
                    params.metadata,
                ),
                callback_context,
            )
            returned: object = await result if inspect.isawaitable(result) else result
            if isinstance(returned, BaseModel):
                returned = returned.model_dump(mode="json", exclude_unset=True)
            if not isinstance(returned, Mapping):
                raise TypeError(
                    "Decision callback must return a DecisionResult or a dict of its fields, "
                    f"not {type(returned).__name__}"
                )
            return DecisionRequestResult.model_validate(dict(returned))

        request = _PendingDecision(asyncio.create_task(invoke()), loop.create_future())
        request.task.add_done_callback(_observe_result)
        pending[context.request_id] = request
        timer = (
            None
            if params.remaining_timeout_ms is None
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
            answered: set[str] = set()
            for question_id, wrapped_answer in validated.answers.items():
                answer = wrapped_answer.root
                question = questions.get(question_id)
                if question is None:
                    raise ValueError("Answer ID must belong to the supplied questions")
                answered.add(question_id)
                if isinstance(answer, DecisionRefusalAnswer):
                    continue
                question_type, criteria = question
                if answer.type != question_type:
                    raise ValueError("Answer type must match the question type or be refusal")
                if isinstance(answer, DecisionChoiceAnswer):
                    if answer.choice not in criteria:
                        raise ValueError(
                            "Answered choice must belong to the question's supplied criteria"
                        )
                    if any(id not in criteria for id in answer.probabilities or {}):
                        raise ValueError(
                            "Probability ID must belong to the question's supplied criteria"
                        )
                    if answer.probabilities is not None:
                        probabilities = answer.probabilities
                        if probabilities.keys() != criteria:
                            raise ValueError(
                                "Probabilities must include every criterion of the question"
                            )
                        total = math.fsum(probabilities.values())
                        # Rounding each value to two decimals can move the sum by 0.005
                        # per criterion, but never by more than 1 in total.
                        tolerance = min(1, max(0.01, 0.005 * len(probabilities)))
                        # Allow floating-point addition error at the inclusive rounding boundary.
                        if abs(total - 1) > tolerance + sys.float_info.epsilon * len(probabilities):
                            raise ValueError(
                                "Choice probabilities must sum to 1 within a tolerance of 0.005 "
                                "per criterion (at least 0.01, at most 1)"
                            )
                        if any(
                            probability > probabilities[answer.choice]
                            for probability in probabilities.values()
                        ):
                            raise ValueError(
                                "Answered choice must have the highest probability "
                                "(ties are allowed)"
                            )
            if answered != questions.keys():
                raise ValueError("Each decision question must have exactly one answer")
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
        "decision.request", DecisionRequestParams, DecisionRequestResult, handle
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
    cancel: Callable[[DecisionCancelParams], None | Awaitable[None]],
) -> Callable[[], None]:
    async def contained(params: DecisionCancelParams) -> None:
        try:
            result = cancel(params)
            if inspect.isawaitable(result):
                await result
        except Exception:
            # Raising here would close the whole connection. A failed cancellation only affects
            # its own request, which its deadline still stops.
            _LOGGER.exception("Decision cancellation listener failed")

    return client.on_notification("decision.cancel", DecisionCancelParams, contained)
