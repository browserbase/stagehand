from __future__ import annotations

import inspect
from collections.abc import Awaitable, Callable

from ._generated.models import (
    DecisionAnsweredResult,
    DecisionCancelParams,
    DecisionChooseParams,
    DecisionChooseResult,
)
from .rpc_client import RPCClient, RPCRequestContext


def register_decision_handler(
    client: RPCClient,
    choose: Callable[
        [DecisionChooseParams, RPCRequestContext],
        DecisionChooseResult | Awaitable[DecisionChooseResult],
    ],
) -> Callable[[], None]:
    async def handle(
        params: DecisionChooseParams, context: RPCRequestContext
    ) -> DecisionChooseResult:
        ids = {choice.id for choice in params.choices}
        result = choose(params, context)
        if inspect.isawaitable(result):
            result = await result
        result = DecisionChooseResult.model_validate(
            result.model_dump(mode="json", exclude_unset=True)
        )
        if isinstance(result.root, DecisionAnsweredResult) and result.root.id not in ids:
            raise ValueError("Answered ID must belong to the supplied choices")
        return result

    return client.on_request_with_context(
        "decision.choose", DecisionChooseParams, DecisionChooseResult, handle
    )


def register_decision_cancellation(
    client: RPCClient,
    cancel: Callable[[DecisionCancelParams], None],
) -> Callable[[], None]:
    return client.on_notification("decision.cancel", DecisionCancelParams, cancel)
