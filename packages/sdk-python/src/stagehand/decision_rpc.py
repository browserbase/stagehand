from __future__ import annotations

import asyncio
import inspect
from collections.abc import Callable

from ._generated.models import (
    DecisionAnsweredResult,
    DecisionCancelParams,
    DecisionChooseParams,
    DecisionChooseResult,
)
from .decision import DecisionChooseCallback, DecisionChooseInput, DecisionContext
from .rpc_client import RPCClient, RPCRequestContext


def register_decision_handler(
    client: RPCClient,
    choose: DecisionChooseCallback,
) -> Callable[[], None]:
    async def handle(
        params: DecisionChooseParams, context: RPCRequestContext
    ) -> DecisionChooseResult:
        ids = {choice.id for choice in params.choices}
        deadline = (
            float("inf")
            if params.timeout_ms is None
            else asyncio.get_running_loop().time() + params.timeout_ms / 1000
        )
        result = choose(
            DecisionChooseInput(params.input, params.instructions, tuple(params.choices)),
            DecisionContext(context.request_id, deadline),
        )
        if inspect.isawaitable(result):
            result = await result
        validated = DecisionChooseResult.model_validate(
            result.model_dump(mode="json", exclude_unset=True)
        )
        if isinstance(validated.root, DecisionAnsweredResult) and validated.root.id not in ids:
            raise ValueError("Answered ID must belong to the supplied choices")
        return validated

    return client.on_request_with_context(
        "decision.choose", DecisionChooseParams, DecisionChooseResult, handle
    )


def register_decision_cancellation(
    client: RPCClient,
    cancel: Callable[[DecisionCancelParams], None],
) -> Callable[[], None]:
    return client.on_notification("decision.cancel", DecisionCancelParams, cancel)
