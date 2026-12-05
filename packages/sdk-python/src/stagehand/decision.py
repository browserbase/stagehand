from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from ._generated.models import DecisionAnsweredResult, DecisionChoice, DecisionRefusedResult


@dataclass(frozen=True)
class DecisionChooseInput:
    input: str
    instructions: str
    choices: tuple[DecisionChoice, ...]


@dataclass(frozen=True)
class DecisionContext:
    """Callback budget; cancellation is delivered as asyncio.CancelledError."""

    request_id: int
    _deadline: float

    def remaining_ms(self) -> float:
        """Remaining milliseconds, or infinity when there is no deadline."""
        return max(0.0, (self._deadline - asyncio.get_running_loop().time()) * 1000)


DecisionChooseOutput = DecisionAnsweredResult | DecisionRefusedResult
DecisionChooseCallback = Callable[
    [DecisionChooseInput, DecisionContext],
    DecisionChooseOutput | Awaitable[DecisionChooseOutput],
]
