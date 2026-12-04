from __future__ import annotations

import asyncio
import inspect
from collections.abc import Callable
from dataclasses import dataclass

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
            question.root.id: (
                question.root.type,
                frozenset(criterion.id for criterion in question.root.criteria)
                if isinstance(question.root, DecisionChoiceQuestion)
                else frozenset(),
            )
            for question in params.questions
        }
        loop = asyncio.get_running_loop()
        deadline = (
            float("inf") if params.timeout_ms is None else loop.time() + params.timeout_ms / 1000
        )
        callback_context = DecisionContext(context.request_id, deadline)
        if callback_context.remaining_ms() == 0:
            raise TimeoutError("Decision timed out")

        async def invoke() -> DecisionRequestResult:
            if callback_context.remaining_ms() == 0:
                raise TimeoutError("Decision timed out")
            result = decide(
                DecisionRequest(
                    tuple(part.root for part in params.state),
                    tuple(question.root for question in params.questions),
                    params.metadata,
                ),
                callback_context,
            )
            if inspect.isawaitable(result):
                result = await result
            return DecisionRequestResult.model_validate(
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
            answered: set[str] = set()
            for wrapped_answer in validated.answers:
                answer = wrapped_answer.root
                question = questions.get(answer.question_id)
                if question is None:
                    raise ValueError("Answer question_id must belong to the supplied questions")
                if answer.question_id in answered:
                    raise ValueError("Each decision question must have exactly one answer")
                answered.add(answer.question_id)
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
                    if any(score.id not in criteria for score in answer.probabilities or []):
                        raise ValueError(
                            "Probability ID must belong to the question's supplied criteria"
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
    cancel: Callable[[DecisionCancelParams], None],
) -> Callable[[], None]:
    return client.on_notification("decision.cancel", DecisionCancelParams, cancel)
