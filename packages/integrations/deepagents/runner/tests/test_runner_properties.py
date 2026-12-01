from __future__ import annotations

import asyncio
import copy
import io
import json
import math
import sys
from collections.abc import AsyncIterator, Coroutine
from pathlib import Path
from typing import Any, NoReturn, TypeVar

import langchain_openai
import pytest
from hypothesis import given
from hypothesis import strategies as st
from hypothesis.stateful import RuleBasedStateMachine, invariant, rule
from langchain_core.messages import AIMessage, ToolMessage
from langgraph.errors import GraphRecursionError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import run_eval as runner  # noqa: E402

SECRET_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
NON_EMPTY_SAFE_TEXT = st.text(
    alphabet=st.characters(blacklist_categories=("Cs",), blacklist_characters="\x00"),
    min_size=1,
    max_size=30,
).filter(lambda s: s.strip() != "")

JSON_SCALARS: st.SearchStrategy[Any] = (
    st.none()
    | st.booleans()
    | st.integers(min_value=-(10**9), max_value=10**9)
    | st.floats(allow_nan=False, allow_infinity=False, width=64)
    | st.text(max_size=25)
)
JSON_DICTS: st.SearchStrategy[dict[str, Any]] = st.dictionaries(
    st.text(max_size=15),
    st.recursive(
        JSON_SCALARS,
        lambda children: (
            st.lists(children, max_size=4)
            | st.dictionaries(st.text(max_size=10), children, max_size=4)
        ),
        max_leaves=10,
    ),
    max_size=5,
)


T = TypeVar("T")


def _run_coro(coro: Coroutine[object, object, T]) -> T:
    return asyncio.run(coro)


def _reject_nan(token: str) -> NoReturn:
    raise ValueError(f"Non-standard JSON token: {token}")


def _assert_strict_jsonl_roundtrip(event: dict[str, Any]) -> dict[str, Any]:
    buf = io.StringIO()
    mp = pytest.MonkeyPatch()
    try:
        mp.setattr(runner.sys, "stdout", buf)
        runner.print_line(event)
    finally:
        mp.undo()
    line = buf.getvalue()
    assert line.endswith("\n")
    assert line.count("\n") == 1
    parsed = json.loads(line, parse_constant=_reject_nan)
    assert isinstance(parsed, dict)
    return parsed


# ---------------------------------------------------------------------------
# _env_float & timeout parsing
# ---------------------------------------------------------------------------


@given(
    raw=st.one_of(
        st.none(),
        st.text(max_size=25).filter(lambda s: "\x00" not in s),
        st.floats(allow_nan=True, allow_infinity=True).map(str),
        st.sampled_from(["", "   ", "-0.0", "0", "0.0", "nan", "NaN", "inf", "-inf", "-1e-9"]),
    ),
    default=st.floats(min_value=0.0, max_value=1e6, allow_nan=False, allow_infinity=False),
)
def test_env_float_invariants(raw: str | None, default: float) -> None:
    mp = pytest.MonkeyPatch()
    try:
        key = "DEEPAGENTS_PROP_ENV_FLOAT"
        if raw is None:
            mp.delenv(key, raising=False)
        else:
            mp.setenv(key, raw)
        result = runner._env_float(key, default)
        assert math.isfinite(result)
        assert result >= 0.0
        if result == 0.0:
            assert math.copysign(1.0, result) == 1.0
        if raw is None or raw.strip() == "":
            assert result == default
        else:
            try:
                parsed = float(raw)
            except ValueError:
                assert result == default
            else:
                if math.isfinite(parsed) and parsed >= 0:
                    assert result == (0.0 if parsed == 0 else parsed)
                else:
                    assert result == default
    finally:
        mp.undo()


@given(
    timeout=st.one_of(
        st.floats(max_value=0.0, allow_nan=False, allow_infinity=False),
        st.sampled_from([float("nan"), float("inf"), float("-inf")]),
    ),
    inner_timeout=st.booleans(),
)
def test_with_optional_timeout_non_positive_or_non_finite_disables_watchdog(
    timeout: float,
    inner_timeout: bool,
) -> None:
    async def op() -> str:
        if inner_timeout:
            raise TimeoutError("inner op timed out")
        return "ok"

    if inner_timeout:
        with pytest.raises(TimeoutError) as exc_info:
            _run_coro(runner._with_optional_timeout(op(), timeout))
        assert not isinstance(exc_info.value, runner._WatchdogExpired)
    else:
        assert _run_coro(runner._with_optional_timeout(op(), timeout)) == "ok"


# ---------------------------------------------------------------------------
# parse_config & main() validation
# ---------------------------------------------------------------------------


@given(
    prompt=st.text(max_size=40),
    system_prompt=st.one_of(st.none(), st.text(max_size=40)),
    model=NON_EMPTY_SAFE_TEXT,
    servers=st.dictionaries(
        st.text(min_size=1, max_size=15),
        st.fixed_dictionaries(
            {
                "command": st.text(min_size=1, max_size=20),
                "args": st.lists(st.text(max_size=15), max_size=4),
                "env": st.one_of(
                    st.none(),
                    st.dictionaries(st.text(max_size=10), st.text(max_size=10), max_size=3),
                ),
                "cwd": st.one_of(st.none(), st.text(max_size=20)),
            }
        ),
        max_size=3,
    ),
    recursion_limit=st.integers(min_value=1, max_value=1000),
    max_tool_steps=st.integers(min_value=1, max_value=1000),
    reasoning_summary=st.sampled_from([None, "auto", "concise", "detailed"]),
    result_schema=st.one_of(st.none(), JSON_DICTS),
)
def test_parse_config_valid_and_defensive_copy(
    prompt: str,
    system_prompt: str | None,
    model: str,
    servers: dict[str, dict[str, Any]],
    recursion_limit: int,
    max_tool_steps: int,
    reasoning_summary: str | None,
    result_schema: dict[str, Any] | None,
) -> None:
    raw: dict[str, Any] = {
        "prompt": prompt,
        "system_prompt": system_prompt,
        "model": model,
        "mcp_servers": copy.deepcopy(servers),
        "recursion_limit": recursion_limit,
        "max_tool_steps": max_tool_steps,
        "reasoning_summary": reasoning_summary,
        "result_schema": copy.deepcopy(result_schema),
    }
    cfg = runner.parse_config(raw)
    assert cfg.prompt == prompt
    assert cfg.system_prompt == system_prompt
    assert cfg.model == model
    assert cfg.recursion_limit == recursion_limit
    assert cfg.max_tool_steps == max_tool_steps
    assert cfg.reasoning_summary == reasoning_summary
    assert cfg.result_schema == result_schema

    # Mutating raw input must not mutate parsed config.
    if isinstance(raw["result_schema"], dict):
        raw["result_schema"]["__mutated__"] = True
        assert cfg.result_schema is not None
        assert "__mutated__" not in cfg.result_schema
    for server_dict in raw["mcp_servers"].values():
        server_dict["args"].append("__mutated__")
        if isinstance(server_dict["env"], dict):
            server_dict["env"]["__mutated__"] = "1"
    for name, server_cfg in cfg.mcp_servers.items():
        assert server_cfg.args == servers[name]["args"]
        assert server_cfg.env == servers[name]["env"]


@given(
    bad_field=st.sampled_from(
        [
            "non_dict",
            "missing_system_prompt",
            "bad_model",
            "bool_recursion_limit",
            "non_positive_recursion_limit",
            "bool_max_tool_steps",
            "non_positive_max_tool_steps",
            "bad_reasoning_summary",
            "bad_result_schema",
            "bad_mcp_servers",
            "empty_server_name",
            "empty_server_command",
            "bad_server_args",
            "bad_server_env",
            "bad_server_cwd",
        ]
    ),
    bool_val=st.booleans(),
    non_pos=st.integers(max_value=0),
    blank=st.text(alphabet=" \t\r\n", max_size=5),
)
def test_parse_config_rejects_malformed_inputs(
    bad_field: str,
    bool_val: bool,
    non_pos: int,
    blank: str,
) -> None:
    base: dict[str, Any] = {
        "prompt": "task",
        "system_prompt": None,
        "model": "openai:gpt-5",
        "mcp_servers": {},
        "recursion_limit": 10,
        "max_tool_steps": 5,
    }
    raw: Any = base
    if bad_field == "non_dict":
        raw = [1, 2, 3]
    elif bad_field == "missing_system_prompt":
        del base["system_prompt"]
    elif bad_field == "bad_model":
        base["model"] = blank
    elif bad_field == "bool_recursion_limit":
        base["recursion_limit"] = bool_val
    elif bad_field == "non_positive_recursion_limit":
        base["recursion_limit"] = non_pos
    elif bad_field == "bool_max_tool_steps":
        base["max_tool_steps"] = bool_val
    elif bad_field == "non_positive_max_tool_steps":
        base["max_tool_steps"] = non_pos
    elif bad_field == "bad_reasoning_summary":
        base["reasoning_summary"] = "invalid-mode"
    elif bad_field == "bad_result_schema":
        base["result_schema"] = ["not-an-object"]
    elif bad_field == "bad_mcp_servers":
        base["mcp_servers"] = []
    elif bad_field == "empty_server_name":
        base["mcp_servers"] = {"": {"command": "echo", "args": []}}
    elif bad_field == "empty_server_command":
        base["mcp_servers"] = {"s": {"command": "", "args": []}}
    elif bad_field == "bad_server_args":
        base["mcp_servers"] = {"s": {"command": "echo", "args": [123]}}
    elif bad_field == "bad_server_env":
        base["mcp_servers"] = {"s": {"command": "echo", "args": [], "env": {"K": 1}}}
    elif bad_field == "bad_server_cwd":
        base["mcp_servers"] = {"s": {"command": "echo", "args": [], "cwd": 42}}

    with pytest.raises(ValueError):
        runner.parse_config(raw)


# ---------------------------------------------------------------------------
# Model routing (build_eval_model)
# ---------------------------------------------------------------------------


@given(
    sep=st.sampled_from(["/", ":"]),
    model_id=st.text(
        alphabet="abcdefghijklmnopqrstuvwxyz0123456789-_.:/@",
        min_size=1,
        max_size=35,
    ).filter(lambda s: s.strip() == s and s != ""),
    pad_left=st.text(alphabet=" \t", max_size=2),
    pad_right=st.text(alphabet=" \t", max_size=2),
    xai_key=st.text(alphabet=SECRET_ALPHABET, min_size=4, max_size=20),
)
def test_build_eval_model_xai_preserves_colons_and_slashes_in_model_id(
    sep: str,
    model_id: str,
    pad_left: str,
    pad_right: str,
    xai_key: str,
) -> None:
    mp = pytest.MonkeyPatch()
    try:
        captured: dict[str, Any] = {}
        sentinel = object()

        def fake_chat_openai(**kwargs: object) -> object:
            captured.update(kwargs)
            return sentinel

        mp.setattr(langchain_openai, "ChatOpenAI", fake_chat_openai)
        mp.setenv("XAI_API_KEY", f"{pad_left}{xai_key}{pad_right}")
        mp.setenv("OPENAI_API_KEY", "sk-must-never-be-used")

        cfg = runner.RunnerConfig("task", None, f"xai{sep}{model_id}", {}, 10, 5)
        result = runner.build_eval_model(cfg)
        assert result is sentinel
        assert captured == {
            "model": model_id,
            "base_url": "https://api.x.ai/v1",
            "api_key": xai_key,
        }
    finally:
        mp.undo()


@given(
    sep=st.sampled_from(["/", ":"]),
    blank=st.text(alphabet=" \t\r\n", max_size=6),
)
def test_build_eval_model_xai_rejects_empty_model_id(sep: str, blank: str) -> None:
    mp = pytest.MonkeyPatch()
    try:
        mp.setenv("XAI_API_KEY", "valid-xai-key")
        cfg = runner.RunnerConfig("task", None, f"xai{sep}{blank}", {}, 10, 5)
        with pytest.raises(ValueError, match="xAI model name"):
            runner.build_eval_model(cfg)
    finally:
        mp.undo()


@given(
    sep=st.sampled_from(["/", ":"]),
    model_id=st.text(alphabet="abcdefghijklmnopqrstuvwxyz0123456789-_", min_size=1, max_size=20),
    bad_key=st.one_of(st.none(), st.text(alphabet=" \t\r\n", max_size=5)),
)
def test_build_eval_model_xai_never_falls_back_to_openai_key(
    sep: str,
    model_id: str,
    bad_key: str | None,
) -> None:
    mp = pytest.MonkeyPatch()
    try:
        mp.setenv("OPENAI_API_KEY", "sk-openai-fallback-secret")
        if bad_key is None:
            mp.delenv("XAI_API_KEY", raising=False)
        else:
            mp.setenv("XAI_API_KEY", bad_key)
        cfg = runner.RunnerConfig("task", None, f"xai{sep}{model_id}", {}, 10, 5)
        with pytest.raises(ValueError, match="XAI_API_KEY"):
            runner.build_eval_model(cfg)
    finally:
        mp.undo()


@given(
    provider=st.sampled_from(["anthropic", "google_genai", "bedrock", "XAI", "OpenAI"]),
    model_id=st.text(alphabet="abcdefghijklmnopqrstuvwxyz0123456789-_.:", min_size=1, max_size=20),
    reasoning=st.sampled_from([None, "auto", "concise", "detailed"]),
)
def test_build_eval_model_passes_through_non_openai_non_xai_models(
    provider: str,
    model_id: str,
    reasoning: str | None,
) -> None:
    spec = f"{provider}:{model_id}"
    cfg = runner.RunnerConfig("task", None, spec, {}, 10, 5, reasoning_summary=reasoning)
    assert runner.build_eval_model(cfg) == spec


# ---------------------------------------------------------------------------
# Usage aggregation algebraic & adversarial properties
# ---------------------------------------------------------------------------

ADVERSARIAL_TOKEN_VALUES: st.SearchStrategy[object] = st.one_of(
    st.none(),
    st.booleans(),
    st.integers(min_value=-1000, max_value=1000),
    st.floats(allow_nan=True, allow_infinity=True),
    st.text(max_size=10),
    st.lists(st.integers(), max_size=2),
)

ADVERSARIAL_USAGE_ENTRY: st.SearchStrategy[Any] = st.one_of(
    st.none(),
    st.just({}),
    st.just("not-a-mapping"),
    st.integers(),
    st.fixed_dictionaries(
        {},
        optional={
            "input_tokens": ADVERSARIAL_TOKEN_VALUES,
            "output_tokens": ADVERSARIAL_TOKEN_VALUES,
            "total_tokens": ADVERSARIAL_TOKEN_VALUES,
            "input_token_details": st.one_of(
                st.none(),
                st.text(max_size=5),
                st.fixed_dictionaries({}, optional={"cache_read": ADVERSARIAL_TOKEN_VALUES}),
            ),
            "output_token_details": st.one_of(
                st.none(),
                st.integers(),
                st.fixed_dictionaries({}, optional={"reasoning": ADVERSARIAL_TOKEN_VALUES}),
            ),
        },
    ),
)


@given(
    left=st.lists(ADVERSARIAL_USAGE_ENTRY, max_size=10),
    right=st.lists(ADVERSARIAL_USAGE_ENTRY, max_size=10),
)
def test_aggregate_usage_non_negative_additive_and_commutative(
    left: list[Any],
    right: list[Any],
) -> None:
    agg_l = runner.aggregate_usage(left)
    agg_r = runner.aggregate_usage(right)
    agg_lr = runner.aggregate_usage(left + right)
    agg_rl = runner.aggregate_usage(right + left)

    assert agg_lr == agg_rl
    assert isinstance(agg_lr["reported"], bool)
    assert agg_lr["reported"] is (agg_l["reported"] or agg_r["reported"])

    for key in (
        "input_tokens",
        "output_tokens",
        "cache_read_input_tokens",
        "reasoning_output_tokens",
        "total_tokens",
    ):
        val = agg_lr[key]
        assert isinstance(val, int) and not isinstance(val, bool)
        assert val >= 0
        assert val == agg_l[key] + agg_r[key]  # type: ignore[operator]


@given(
    bad_val=st.one_of(
        st.none(),
        st.booleans(),
        st.integers(max_value=-1),
        st.floats(allow_nan=True, allow_infinity=True),
        st.text(max_size=10),
    )
)
def test_aggregate_usage_rejects_negative_bool_and_non_int_as_zero_and_unreported(
    bad_val: object,
) -> None:
    res = runner.aggregate_usage(
        [
            {
                "input_tokens": bad_val,
                "output_tokens": bad_val,
                "total_tokens": bad_val,
                "input_token_details": {"cache_read": bad_val},
                "output_token_details": {"reasoning": bad_val},
            }
        ]
    )
    assert res == {
        "input_tokens": 0,
        "output_tokens": 0,
        "cache_read_input_tokens": 0,
        "reasoning_output_tokens": 0,
        "total_tokens": 0,
        "reported": False,
    }


# ---------------------------------------------------------------------------
# Content blocks, reasoning, images, message_events, _final_text, print_line
# ---------------------------------------------------------------------------


@given(
    prose=st.lists(st.text(min_size=1, max_size=20), max_size=3),
    reasoning_items=st.lists(st.text(min_size=1, max_size=20), max_size=3),
    img_data=st.text(alphabet=SECRET_ALPHABET, min_size=4, max_size=20),
    img_mime=st.sampled_from(["image/png", "image/jpeg"]),
    use_null_primary_image_keys=st.booleans(),
)
def test_content_blocks_separation_and_image_fallback(
    prose: list[str],
    reasoning_items: list[str],
    img_data: str,
    img_mime: str,
    use_null_primary_image_keys: bool,
) -> None:
    image_block: dict[str, Any] = (
        {"type": "image", "base64": None, "data": img_data, "mime_type": None, "mimeType": img_mime}
        if use_null_primary_image_keys
        else {"type": "image", "base64": img_data, "mime_type": img_mime}
    )
    blocks: list[Any] = [
        {"type": "reasoning", "summary": [{"text": ""}, *[{"text": r} for r in reasoning_items]]},
        {"type": "function_call", "name": "run", "arguments": '{"secret":"hidden"}'},
        {"type": "tool_use", "id": "t1", "name": "run", "input": {}},
        image_block,
        *[{"type": "text", "text": p} for p in prose],
    ]
    assert runner.flatten_text(blocks) == "\n".join(prose)
    assert runner.reasoning_text(blocks) == "\n".join(reasoning_items)
    assert runner.extract_images(blocks) == [{"data": img_data, "mime_type": img_mime}]


@given(fallback_text=st.text(min_size=1, max_size=30))
def test_reasoning_text_falls_back_when_summary_is_empty_list(fallback_text: str) -> None:
    blocks = [{"type": "reasoning", "summary": [], "reasoning": fallback_text}]
    assert runner.reasoning_text(blocks) == fallback_text


@given(
    call_id=st.one_of(st.none(), st.text(max_size=15)),
    call_name=st.one_of(st.none(), st.text(max_size=15)),
    nan_val=st.sampled_from([float("nan"), float("inf"), float("-inf"), 1.5, "ok"]),
)
def test_message_events_handles_none_ids_and_non_finite_args_strictly_json(
    call_id: str | None,
    call_name: str | None,
    nan_val: object,
) -> None:
    msg = AIMessage(
        content="hi",
        tool_calls=[
            {
                "id": call_id,  # type: ignore[typeddict-item]
                "name": call_name or "",
                "args": {"v": nan_val},
            }
        ],
    )
    # Also simulate raw None name on tool_calls dict.
    msg.tool_calls[0]["name"] = call_name  # type: ignore[typeddict-item]
    events = runner.message_events(msg, {})
    assert len(events) == 2
    tc = events[1]
    assert tc["id"] == ("" if call_id is None else call_id)
    assert tc["name"] == ("" if call_name is None else call_name)
    for event in events:
        _assert_strict_jsonl_roundtrip(event)


@given(
    structured=st.one_of(
        JSON_DICTS,
        st.just({"bad": float("nan")}),
        st.just({"inf": float("inf")}),
        st.just({"set": {1, 2, 3}}),
    )
)
def test_final_text_always_produces_strict_valid_json(structured: object) -> None:
    text = runner._final_text("fallback", structured)
    parsed = json.loads(text, parse_constant=_reject_nan)
    assert parsed is not None


def test_final_text_and_print_line_handle_circular_structures() -> None:
    circular: dict[str, Any] = {}
    circular["self"] = circular
    text = runner._final_text("fallback", circular)
    assert json.loads(text, parse_constant=_reject_nan) is not None
    _assert_strict_jsonl_roundtrip({"type": "tool_result", "structured": circular, "ts": 1.0})


# ---------------------------------------------------------------------------
# Secret redaction & hygiene properties
# ---------------------------------------------------------------------------


@given(
    short_secret=st.text(alphabet=SECRET_ALPHABET, min_size=6, max_size=10).map(
        lambda s: f"S9{s}X7"
    ),
    prefix=st.text(alphabet=SECRET_ALPHABET, min_size=3, max_size=8).map(lambda s: f"P8{s}"),
    suffix=st.text(alphabet=SECRET_ALPHABET, min_size=3, max_size=8).map(lambda s: f"{s}Q3"),
    sk_tail=st.text(alphabet=SECRET_ALPHABET, min_size=8, max_size=16).map(lambda s: f"T7{s}V5"),
    bb_tail=st.text(alphabet=SECRET_ALPHABET, min_size=8, max_size=16).map(lambda s: f"B6{s}W4"),
    bearer=st.text(alphabet=SECRET_ALPHABET, min_size=10, max_size=20).map(lambda s: f"R5{s}Y2"),
    url_pass=st.text(alphabet=SECRET_ALPHABET, min_size=6, max_size=15).map(lambda s: f"U4{s}Z1"),
)
def test_sanitize_error_overlapping_env_secrets_patterns_and_idempotence(
    short_secret: str,
    prefix: str,
    suffix: str,
    sk_tail: str,
    bb_tail: str,
    bearer: str,
    url_pass: str,
) -> None:
    long_secret = f"{prefix}{short_secret}{suffix}"
    mp = pytest.MonkeyPatch()
    try:
        # Register shorter secret BEFORE longer secret to expose ordering bugs.
        mp.setenv("TEST_A_SECRET", short_secret)
        mp.setenv("TEST_B_SECRET", long_secret)
        raw = (
            f"err {long_secret} {short_secret} "
            f"https://user:{url_pass}@example.test/ws?apiKey={long_secret}&ok=1 "
            f"sk-abcdef{sk_tail} bb_live_abcd{bb_tail} Bearer {bearer}"
        )
        sanitized = runner.sanitize_error(raw)
        assert long_secret not in sanitized
        assert short_secret not in sanitized
        assert f"{prefix}[redacted]{suffix}" not in sanitized
        assert url_pass not in sanitized
        assert sk_tail not in sanitized
        assert bb_tail not in sanitized
        assert bearer not in sanitized
        # Idempotence: sanitizing twice yields identical output.
        assert runner.sanitize_error(sanitized) == sanitized
    finally:
        mp.undo()


@given(
    secret=st.text(alphabet=SECRET_ALPHABET, min_size=10, max_size=20).map(lambda s: f"K9{s}M7"),
)
def test_sanitize_event_redacts_nested_dict_keys_values_and_tuples(secret: str) -> None:
    token = f"sk-abcdef{secret}"
    event = {
        "type": "tool_result",
        "ok": False,
        "text": f"failed {token}",
        "structured": {
            f"https://u:{secret}@host/p?token={secret}": (f"Bearer {secret}", [token]),
        },
    }
    sanitized = runner._sanitize_event(event)
    assert sanitized["type"] == "tool_result"
    serialized = json.dumps(sanitized)
    assert secret not in serialized
    assert token not in serialized


# ---------------------------------------------------------------------------
# Stream cleanup on mid-stream failure / cancellation / GraphRecursionError
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("failure_mode", ["exception", "cancelled", "recursion"])
async def test_run_always_closes_stream_before_exit_stack_on_midstream_abort(
    monkeypatch: pytest.MonkeyPatch,
    failure_mode: str,
) -> None:
    close_order: list[str] = []

    class TrackingStack:
        async def aclose(self) -> None:
            close_order.append("stack")

    class TrackingStream:
        def __init__(self) -> None:
            self._step = 0

        def __aiter__(self) -> AsyncIterator[dict[str, Any]]:
            return self

        async def __anext__(self) -> dict[str, Any]:
            self._step += 1
            if self._step == 1:
                return {"agent": {"messages": [AIMessage(content="step 1")]}}
            if failure_mode == "recursion":
                raise GraphRecursionError("limit hit")
            if failure_mode == "cancelled":
                raise asyncio.CancelledError()
            raise RuntimeError("boom sk-abcdef1234567890")

        async def aclose(self) -> None:
            close_order.append("stream")

    class Agent:
        def astream(self, *_args: object, **_kwargs: object) -> TrackingStream:
            return TrackingStream()

    monkeypatch.setattr(runner, "AsyncExitStack", TrackingStack)
    cfg = runner.RunnerConfig("task", None, "fake:m", {}, 10, 5)
    events: list[dict[str, Any]] = []
    exit_code = await runner.run(cfg, build_agent=lambda *_: Agent(), emit=events.append)

    assert close_order == ["stream", "stack"]
    assert exit_code == (0 if failure_mode == "recursion" else 1)
    assert events[-2]["type"] == "final"
    assert events[-1]["type"] == "usage"
    for event in events:
        _assert_strict_jsonl_roundtrip(event)


async def test_run_closes_exit_stack_even_when_stream_aclose_raises_cancelled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    close_order: list[str] = []

    class TrackingStack:
        async def aclose(self) -> None:
            close_order.append("stack")

    class CancellingStream:
        def __aiter__(self) -> AsyncIterator[dict[str, Any]]:
            return self

        async def __anext__(self) -> dict[str, Any]:
            raise StopAsyncIteration

        async def aclose(self) -> None:
            close_order.append("stream")
            raise asyncio.CancelledError()

    class Agent:
        def astream(self, *_args: object, **_kwargs: object) -> CancellingStream:
            return CancellingStream()

    monkeypatch.setattr(runner, "AsyncExitStack", TrackingStack)
    cfg = runner.RunnerConfig("task", None, "fake:m", {}, 10, 5)
    events: list[dict[str, Any]] = []
    with pytest.raises(asyncio.CancelledError):
        await runner.run(cfg, build_agent=lambda *_: Agent(), emit=events.append)

    assert close_order == ["stream", "stack"]


@given(
    wall=st.sampled_from([0.0, -1.0, float("nan"), float("inf"), float("-inf")]),
    inactivity=st.sampled_from([0.0, -1.0, float("nan"), float("inf"), float("-inf")]),
)
def test_run_handles_non_positive_and_non_finite_watchdogs_gracefully(
    wall: float,
    inactivity: float,
) -> None:
    class Agent:
        async def astream(self, *_args: object, **_kwargs: object) -> AsyncIterator[dict[str, Any]]:
            yield {"agent": {"messages": [AIMessage(content="ok")]}}

    mp = pytest.MonkeyPatch()
    try:
        mp.setattr(runner, "WALL_TIMEOUT_S", wall)
        mp.setattr(runner, "INACTIVITY_TIMEOUT_S", inactivity)
        events: list[dict[str, Any]] = []
        cfg = runner.RunnerConfig("task", None, "fake:m", {}, 10, 5)
        exit_code = _run_coro(runner.run(cfg, build_agent=lambda *_: Agent(), emit=events.append))
        assert exit_code == 0
        assert events[-2]["type"] == "final"
        assert events[-2]["text"] == "ok"
        assert events[-1]["type"] == "usage"
    finally:
        mp.undo()


@given(
    event_type=st.sampled_from(
        ["assistant", "tool_call", "tool_result", "error", "final", "usage"]
    ),
    name=st.sampled_from([runner.RESULT_TOOL_NAME, "snapshot", "run", ""]),
    has_schema=st.booleans(),
    shadowed_by_mcp=st.booleans(),
)
def test_is_answer_event_contract(
    event_type: str,
    name: str,
    has_schema: bool,
    shadowed_by_mcp: bool,
) -> None:
    cfg = runner.RunnerConfig(
        prompt="p",
        system_prompt=None,
        model="fake:m",
        mcp_servers={},
        recursion_limit=10,
        max_tool_steps=5,
        result_schema={"type": "object"} if has_schema else None,
    )
    tool_servers = {runner.RESULT_TOOL_NAME: "browser"} if shadowed_by_mcp else {}
    event = {"type": event_type, "name": name}
    expected = (
        has_schema
        and event_type in ("tool_call", "tool_result")
        and name == runner.RESULT_TOOL_NAME
        and not shadowed_by_mcp
    )
    assert runner._is_answer_event(event, cfg, tool_servers) is expected


@given(
    stdin_payload=st.one_of(
        st.just("{not valid json sk-abcdef1234567890"),
        st.just("[1, 2, 3]"),
        st.just('"just-a-string"'),
        st.just(
            json.dumps(
                {
                    "prompt": "hi",
                    "model": "   ",
                    "system_prompt": None,
                    "mcp_servers": {},
                    "recursion_limit": 1,
                    "max_tool_steps": 1,
                }
            )
        ),
        st.just(
            json.dumps(
                {
                    "prompt": "hi",
                    "model": "x",
                    "system_prompt": None,
                    "mcp_servers": {},
                    "recursion_limit": True,
                    "max_tool_steps": 1,
                }
            )
        ),
    )
)
def test_main_invalid_stdin_returns_2_with_strict_sanitized_error(stdin_payload: str) -> None:
    mp = pytest.MonkeyPatch()
    try:
        stdout = io.StringIO()
        mp.setattr(runner.sys, "stdin", io.StringIO(stdin_payload))
        mp.setattr(runner.sys, "stdout", stdout)
        mp.setattr(runner.signal, "signal", lambda *_args: None)
        code = runner.main()
        assert code == 2
        lines = [line for line in stdout.getvalue().splitlines() if line]
        assert len(lines) == 1
        parsed = json.loads(lines[0], parse_constant=_reject_nan)
        assert parsed["type"] == "error"
        assert parsed["kind"] == "config"
        assert "1234567890" not in parsed["message"]
    finally:
        mp.undo()


# ---------------------------------------------------------------------------
# Stateful RuleBasedStateMachine for run() trace oracle
# ---------------------------------------------------------------------------


class EvalRunStreamMachine(RuleBasedStateMachine):
    """Generates arbitrary multi-step agent stream traces and verifies run() against an oracle."""

    def __init__(self) -> None:
        super().__init__()
        self.chunks: list[Any] = []
        self.max_tool_steps = 3
        self.has_schema = False
        self.secret = "sk-abcdef9876543210zz"
        self.next_id = 1
        self.known_ai_messages: list[AIMessage] = []
        self.known_tool_messages: list[ToolMessage] = []
        self.terminal_mode = "normal"

    @rule(
        max_steps=st.integers(min_value=1, max_value=5),
        has_schema=st.booleans(),
        terminal=st.sampled_from(["normal", "recursion", "exception"]),
    )
    def configure_run(self, max_steps: int, has_schema: bool, terminal: str) -> None:
        if not self.chunks:
            self.max_tool_steps = max_steps
            self.has_schema = has_schema
            self.terminal_mode = terminal

    @rule(
        text=st.text(alphabet="abcde 123", max_size=15),
        include_secret=st.booleans(),
        in_tok=st.one_of(st.none(), st.booleans(), st.integers(min_value=-5, max_value=50)),
        out_tok=st.one_of(st.none(), st.booleans(), st.integers(min_value=-5, max_value=50)),
        with_id=st.booleans(),
    )
    def append_ai_chunk(
        self,
        text: str,
        include_secret: bool,
        in_tok: object,
        out_tok: object,
        with_id: bool,
    ) -> None:
        content = f"{text} {self.secret}" if include_secret else text
        msg_id = f"ai-{self.next_id}" if with_id else None
        self.next_id += 1
        usage_meta: dict[str, Any] | None = None
        if isinstance(in_tok, int) and not isinstance(in_tok, bool) and in_tok >= 0:
            usage_meta = {
                "input_tokens": in_tok,
                "output_tokens": out_tok
                if isinstance(out_tok, int) and not isinstance(out_tok, bool) and out_tok >= 0
                else 0,
                "total_tokens": in_tok,
            }
        msg = AIMessage(id=msg_id, content=content, usage_metadata=usage_meta)
        self.known_ai_messages.append(msg)
        self.chunks.append({"model": {"messages": [msg]}})

    @rule(
        ok=st.booleans(),
        is_eval_result=st.booleans(),
        include_secret=st.booleans(),
    )
    def append_tool_result(
        self,
        ok: bool,
        is_eval_result: bool,
        include_secret: bool,
    ) -> None:
        call_id = f"call-{self.next_id}"
        self.next_id += 1
        name = runner.RESULT_TOOL_NAME if (is_eval_result and self.has_schema) else "snapshot"
        body = f"res {self.secret}" if include_secret else "res ok"
        msg = ToolMessage(
            id=f"tool-{call_id}",
            tool_call_id=call_id,
            name=name,
            content=body,
            status="success" if ok else "error",
        )
        self.known_tool_messages.append(msg)
        self.chunks.append({"tools": {"messages": [msg]}})

    @rule()
    def append_duplicate_messages(self) -> None:
        dups: list[Any] = []
        if self.known_ai_messages:
            dups.append(self.known_ai_messages[-1])
        if self.known_tool_messages:
            dups.append(self.known_tool_messages[-1])
        if dups:
            self.chunks.append({"summarization": {"messages": dups}})

    @rule()
    def append_garbage_chunk(self) -> None:
        self.chunks.append("not-a-dict")
        self.chunks.append({"bad": "not-a-dict-update"})

    @rule(answer=st.text(alphabet="abc123", min_size=1, max_size=10))
    def append_structured_response(self, answer: str) -> None:
        self.chunks.append({"agent": {"structured_response": {"answer": answer}}})

    @invariant()
    def verify_run_matches_reference_oracle(self) -> None:
        close_order: list[str] = []
        chunks_snapshot = list(self.chunks)
        terminal = self.terminal_mode

        class TrackingStack:
            async def aclose(self) -> None:
                close_order.append("stack")

        class FakeStream:
            def __init__(self) -> None:
                self._index = 0

            def __aiter__(self) -> AsyncIterator[object]:
                return self

            async def __anext__(self) -> object:
                if self._index < len(chunks_snapshot):
                    item = chunks_snapshot[self._index]
                    self._index += 1
                    return item
                if terminal == "recursion":
                    raise GraphRecursionError("recursion limit")
                if terminal == "exception":
                    raise RuntimeError(f"boom {self_secret}")
                raise StopAsyncIteration

            async def aclose(self) -> None:
                close_order.append("stream")

        self_secret = self.secret

        class Agent:
            def astream(self, *_args: object, **_kwargs: object) -> FakeStream:
                return FakeStream()

        cfg = runner.RunnerConfig(
            prompt="p",
            system_prompt=None,
            model="fake:m",
            mcp_servers={},
            recursion_limit=10,
            max_tool_steps=self.max_tool_steps,
            result_schema={"type": "object"} if self.has_schema else None,
        )
        mp = pytest.MonkeyPatch()
        try:
            mp.setattr(runner, "AsyncExitStack", TrackingStack)
            mp.setattr(runner, "INACTIVITY_TIMEOUT_S", 0.0)
            mp.setattr(runner, "WALL_TIMEOUT_S", 0.0)
            events: list[dict[str, Any]] = []
            exit_code = _run_coro(
                runner.run(cfg, build_agent=lambda *_: Agent(), emit=events.append)
            )
        finally:
            mp.undo()

        # Stream MUST always close before AsyncExitStack.
        assert close_order == ["stream", "stack"]

        # Terminal events invariant: last two events are ALWAYS final then usage.
        assert len(events) >= 2
        assert events[-2]["type"] == "final"
        assert events[-1]["type"] == "usage"

        # Every event must serialize cleanly as strict JSON with finite ts.
        for event in events:
            assert isinstance(event["ts"], float) and math.isfinite(event["ts"])
            _assert_strict_jsonl_roundtrip(event)

        # Failed tools and errors must never leak secrets.
        had_failure = False
        for event in events:
            if event["type"] == "error" or (
                event["type"] == "tool_result" and event.get("ok") is False
            ):
                had_failure = True
                assert self.secret not in json.dumps(event)
        if had_failure:
            assert self.secret not in events[-2]["text"]

        # Tool result count never exceeds max_tool_steps (single-message tool chunks here).
        tool_results = [e for e in events if e["type"] == "tool_result"]
        assert len(tool_results) <= self.max_tool_steps
        if self.has_schema:
            assert all(e["name"] != runner.RESULT_TOOL_NAME for e in tool_results)

        # Deduplication: no tool_result ID emitted twice.
        tool_ids = [e["id"] for e in tool_results if e["id"]]
        assert len(tool_ids) == len(set(tool_ids))

        # Usage counters are always non-negative non-bool ints.
        usage_event = events[-1]
        for key in (
            "input_tokens",
            "output_tokens",
            "cache_read_input_tokens",
            "reasoning_output_tokens",
            "total_tokens",
        ):
            assert isinstance(usage_event[key], int) and not isinstance(usage_event[key], bool)
            assert usage_event[key] >= 0

        # Exit code check: only unhandled exception (not preempted by budget) returns 1.
        hit_budget = any(
            e["type"] == "error" and e.get("kind") == "tool_step_budget" for e in events
        )
        if terminal == "exception" and not hit_budget:
            assert exit_code == 1
        else:
            assert exit_code == 0


TestEvalRunStream = EvalRunStreamMachine.TestCase
