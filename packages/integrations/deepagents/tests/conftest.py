from __future__ import annotations

import os

import pytest
from hypothesis import settings


def _positive_int_env(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value > 0 else default


def pytest_configure(config: pytest.Config) -> None:
    _ = config
    default_examples = _positive_int_env("HYPOTHESIS_MAX_EXAMPLES", 100)
    nightly_examples = _positive_int_env("HYPOTHESIS_MAX_EXAMPLES", 1000)

    settings.register_profile(
        "default",
        max_examples=default_examples,
        derandomize=True,
        deadline=None,
        stateful_step_count=30,
    )
    settings.register_profile(
        "nightly",
        max_examples=nightly_examples,
        derandomize=False,
        deadline=None,
        stateful_step_count=60,
    )
    profile = os.environ.get("HYPOTHESIS_PROFILE", "default")
    settings.load_profile(profile if profile in {"default", "nightly"} else "default")
