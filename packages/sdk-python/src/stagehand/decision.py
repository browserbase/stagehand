from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import TypeAlias

from ._generated import input_types as _inputs
from ._generated.models import (
    DecisionBooleanQuestion,
    DecisionChoiceQuestion,
    DecisionRequestMetadata,
    DecisionRequestResult,
    DecisionTextStatePart,
)

DecisionQuestion: TypeAlias = DecisionChoiceQuestion | DecisionBooleanQuestion
DecisionStatePart: TypeAlias = DecisionTextStatePart


@dataclass(frozen=True)
class DecisionRequest:
    state: tuple[DecisionStatePart, ...]
    questions: Mapping[str, DecisionQuestion]
    metadata: DecisionRequestMetadata | None = None


@dataclass(frozen=True)
class DecisionContext:
    """Callback budget; cancellation is delivered as asyncio.CancelledError."""

    request_id: int
    _deadline: float
    # The event loop's clock, kept so a provider call moved to a worker thread can still read it.
    _clock: Callable[[], float]

    def remaining_ms(self) -> float:
        """Remaining milliseconds, or infinity when there is no deadline."""
        return max(0.0, (self._deadline - self._clock()) * 1000)


DecisionResult = DecisionRequestResult
# A callback may return the model or the same fields as a plain dict.
DecisionResultInput: TypeAlias = DecisionResult | _inputs.DecisionRequestResult
DecisionCallback = Callable[
    [DecisionRequest, DecisionContext],
    DecisionResultInput | Awaitable[DecisionResultInput],
]
