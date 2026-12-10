from __future__ import annotations

import asyncio
import base64
import io
import json
import math
from collections.abc import Coroutine
from typing import Any, NoReturn, TypeVar
from unittest.mock import AsyncMock

import pytest
from hypothesis import given
from hypothesis import strategies as st
from hypothesis.stateful import RuleBasedStateMachine, invariant, rule

from stagehand_deepagents import server as server_module
from stagehand_deepagents.runtime import BrowserTools, RuntimeConfig
from stagehand_deepagents.server import (
    _PROTOCOL_VERSION,
    _SUPPORTED_PROTOCOL_VERSIONS,
    TOOLS,
    StdioServer,
    serve,
)

VALID_IDS: st.SearchStrategy[str | int | float | None] = st.one_of(
    st.none(),
    st.text(max_size=30),
    st.integers(min_value=-(10**9), max_value=10**9),
    st.floats(allow_nan=False, allow_infinity=False, width=64),
)

INVALID_IDS: st.SearchStrategy[object] = st.one_of(
    st.booleans(),
    st.lists(st.integers(), max_size=3),
    st.dictionaries(st.text(max_size=5), st.integers(), max_size=2),
    st.sampled_from([float("nan"), float("inf"), float("-inf")]),
)

SECRET_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"


T = TypeVar("T")


def _run_coro(coro: Coroutine[object, object, T]) -> T:
    return asyncio.run(coro)


def _reject_nan(token: str) -> NoReturn:
    raise ValueError(f"Non-standard JSON token: {token}")


def _assert_strict_json(payload: object) -> None:
    encoded = json.dumps(payload, separators=(",", ":"), allow_nan=False)
    decoded = json.loads(encoded, parse_constant=_reject_nan)
    assert isinstance(decoded, dict)


@given(
    non_dict=st.one_of(
        st.none(),
        st.booleans(),
        st.integers(),
        st.floats(allow_nan=False, allow_infinity=False),
        st.text(max_size=30),
        st.lists(st.integers(), max_size=5),
    )
)
def test_handle_rejects_non_dict_requests(non_dict: object) -> None:
    server = StdioServer(RuntimeConfig())
    response = _run_coro(server.handle(non_dict))  # type: ignore[arg-type]
    assert response is not None
    assert response["jsonrpc"] == "2.0"
    assert response["id"] is None
    assert response["error"]["code"] == -32600
    assert server._tools is None
    _assert_strict_json(response)


@given(method=st.one_of(st.none(), st.text(max_size=30), st.integers()))
def test_handle_notifications_return_none_and_never_launch(method: object) -> None:
    mp = pytest.MonkeyPatch()
    try:
        start = AsyncMock()
        mp.setattr(BrowserTools, "start", start)
        server = StdioServer(RuntimeConfig())
        req: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        assert _run_coro(server.handle(req)) is None
        start.assert_not_awaited()
    finally:
        mp.undo()


@pytest.mark.parametrize("method", ["ping", "tools/list", "initialize"])
async def test_handle_explicit_null_id_returns_response_with_null_id(
    monkeypatch: pytest.MonkeyPatch,
    method: str,
) -> None:
    start = AsyncMock()
    monkeypatch.setattr(BrowserTools, "start", start)
    server = StdioServer(RuntimeConfig())
    response = await server.handle({"jsonrpc": "2.0", "id": None, "method": method})
    assert response is not None
    assert response["jsonrpc"] == "2.0"
    assert response["id"] is None
    assert "result" in response
    start.assert_not_awaited()
    _assert_strict_json(response)


async def test_handle_explicit_null_id_returns_errors_for_invalid_and_unknown_methods() -> None:
    server = StdioServer(RuntimeConfig())
    invalid = await server.handle({"jsonrpc": "2.0", "id": None, "method": ""})
    assert invalid is not None
    assert invalid["id"] is None
    assert invalid["error"]["code"] == -32600
    _assert_strict_json(invalid)

    unknown = await server.handle({"jsonrpc": "2.0", "id": None, "method": "does/not/exist"})
    assert unknown is not None
    assert unknown["id"] is None
    assert unknown["error"]["code"] == -32601
    _assert_strict_json(unknown)


@given(bad_id=INVALID_IDS, method=st.sampled_from(["ping", "tools/list", "initialize"]))
def test_handle_rejects_invalid_ids_without_launching(bad_id: object, method: str) -> None:
    mp = pytest.MonkeyPatch()
    try:
        start = AsyncMock()
        mp.setattr(BrowserTools, "start", start)
        server = StdioServer(RuntimeConfig())
        response = _run_coro(server.handle({"jsonrpc": "2.0", "id": bad_id, "method": method}))
        assert response is not None
        assert response["id"] is None
        assert response["error"]["code"] == -32600
        start.assert_not_awaited()
        _assert_strict_json(response)
    finally:
        mp.undo()


@given(
    req_id=VALID_IDS,
    bad_method=st.one_of(st.none(), st.just(""), st.booleans(), st.integers(), st.lists(st.text())),
)
def test_handle_rejects_missing_or_non_string_method(req_id: object, bad_method: object) -> None:
    server = StdioServer(RuntimeConfig())
    response = _run_coro(server.handle({"jsonrpc": "2.0", "id": req_id, "method": bad_method}))
    assert response is not None
    assert response["id"] == req_id
    assert response["error"]["code"] == -32600
    _assert_strict_json(response)


@given(
    req_id=VALID_IDS,
    method=st.text(min_size=1, max_size=40).filter(
        lambda m: m not in {"initialize", "ping", "tools/list", "tools/call"}
    ),
)
def test_handle_unknown_method_returns_32601(req_id: object, method: str) -> None:
    server = StdioServer(RuntimeConfig())
    response = _run_coro(server.handle({"jsonrpc": "2.0", "id": req_id, "method": method}))
    assert response is not None
    assert response["id"] == req_id
    assert response["error"]["code"] == -32601
    _assert_strict_json(response)


@given(
    req_id=VALID_IDS,
    version=st.one_of(
        st.sampled_from(sorted(_SUPPORTED_PROTOCOL_VERSIONS)),
        st.none(),
        st.text(max_size=30),
        st.integers(),
        st.booleans(),
        st.lists(st.text(max_size=5), max_size=3),
    ),
)
def test_initialize_protocol_version_negotiation(req_id: object, version: object) -> None:
    mp = pytest.MonkeyPatch()
    try:
        start = AsyncMock()
        mp.setattr(BrowserTools, "start", start)
        server = StdioServer(RuntimeConfig())
        response = _run_coro(
            server.handle(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": "initialize",
                    "params": {"protocolVersion": version},
                }
            )
        )
        assert response is not None
        negotiated = response["result"]["protocolVersion"]
        assert negotiated in _SUPPORTED_PROTOCOL_VERSIONS
        expected = (
            version
            if isinstance(version, str) and version in _SUPPORTED_PROTOCOL_VERSIONS
            else _PROTOCOL_VERSION
        )
        assert negotiated == expected
        start.assert_not_awaited()
        _assert_strict_json(response)
    finally:
        mp.undo()


@pytest.mark.parametrize(
    ("requested", "expected"),
    [
        ("2024-11-05", "2024-11-05"),
        ("2025-03-26", "2025-03-26"),
        ("2025-06-18", "2025-06-18"),
        ("2025-11-25", "2025-11-25"),
        ("2099-01-01", _PROTOCOL_VERSION),
        ("unsupported-version", _PROTOCOL_VERSION),
        (" 2025-06-18 ", _PROTOCOL_VERSION),
        ("", _PROTOCOL_VERSION),
        ("   ", _PROTOCOL_VERSION),
    ],
)
async def test_initialize_protocol_version_supported_and_fallback(
    requested: str,
    expected: str,
) -> None:
    server = StdioServer(RuntimeConfig())
    response = await server.handle(
        {
            "jsonrpc": "2.0",
            "id": "init",
            "method": "initialize",
            "params": {"protocolVersion": requested},
        }
    )
    assert response is not None
    assert response["result"]["protocolVersion"] == expected
    assert response["result"]["protocolVersion"] in _SUPPORTED_PROTOCOL_VERSIONS
    assert server._tools is None


@given(
    req_id=VALID_IDS,
    params=st.one_of(
        st.none(),
        st.integers(),
        st.text(max_size=20),
        st.lists(st.integers(), max_size=3),
        st.fixed_dictionaries(
            {
                "name": st.text(max_size=20).filter(
                    lambda n: n not in {"run", "snapshot", "screenshot"}
                ),
                "arguments": st.just({}),
            }
        ),
        st.fixed_dictionaries(
            {
                "name": st.sampled_from(["run", "snapshot", "screenshot"]),
                "arguments": st.one_of(
                    st.none(), st.integers(), st.text(max_size=10), st.lists(st.integers())
                ),
            }
        ),
        # run: non-string code, non-list actions, both, or neither
        st.fixed_dictionaries(
            {
                "name": st.just("run"),
                "arguments": st.one_of(
                    st.just({}),
                    st.fixed_dictionaries({"code": st.just("return 1"), "actions": st.just([])}),
                    st.fixed_dictionaries(
                        {"code": st.just("return 1"), "actions": st.text(max_size=10)}
                    ),
                    st.fixed_dictionaries(
                        {"code": st.integers(), "actions": st.just([{"op": "click", "id": "1-1"}])}
                    ),
                    st.fixed_dictionaries({"code": st.one_of(st.integers(), st.booleans())}),
                    st.fixed_dictionaries(
                        {"actions": st.one_of(st.text(max_size=10), st.integers())}
                    ),
                ),
            }
        ),
        # snapshot: non-bool includeIframes
        st.fixed_dictionaries(
            {
                "name": st.just("snapshot"),
                "arguments": st.fixed_dictionaries(
                    {"includeIframes": st.one_of(st.integers(), st.text(max_size=10), st.none())}
                ),
            }
        ),
        # screenshot: bad fullPage, bad type, bool/non-num/non-finite/OOB quality, png+quality
        st.fixed_dictionaries(
            {
                "name": st.just("screenshot"),
                "arguments": st.one_of(
                    st.fixed_dictionaries(
                        {"fullPage": st.one_of(st.integers(), st.text(max_size=5))}
                    ),
                    st.fixed_dictionaries(
                        {"type": st.text(max_size=15).filter(lambda t: t not in {"png", "jpeg"})}
                    ),
                    st.fixed_dictionaries(
                        {
                            "type": st.just("jpeg"),
                            "quality": st.one_of(
                                st.booleans(),
                                st.text(max_size=5),
                                st.sampled_from(
                                    [float("nan"), float("inf"), float("-inf"), -1, 101]
                                ),
                            ),
                        }
                    ),
                    st.fixed_dictionaries(
                        {
                            "type": st.just("png"),
                            "quality": st.integers(min_value=0, max_value=100),
                        }
                    ),
                ),
            }
        ),
    ),
)
def test_invalid_tools_call_never_launches_browser(req_id: object, params: object) -> None:
    mp = pytest.MonkeyPatch()
    try:
        start = AsyncMock()
        mp.setattr(BrowserTools, "start", start)
        server = StdioServer(RuntimeConfig())
        response = _run_coro(
            server.handle(
                {"jsonrpc": "2.0", "id": req_id, "method": "tools/call", "params": params}
            )
        )
        assert response is not None
        assert response["id"] == req_id
        assert response["result"]["isError"] is True
        start.assert_not_awaited()
        assert server._tools is None
        _assert_strict_json(response)
    finally:
        mp.undo()


@given(
    short_secret=st.text(alphabet=SECRET_ALPHABET, min_size=6, max_size=10).map(
        lambda s: f"S9{s}X7"
    ),
    extra=st.text(alphabet=SECRET_ALPHABET, min_size=4, max_size=12).map(lambda s: f"E8{s}K3"),
    sk_tail=st.text(alphabet=SECRET_ALPHABET, min_size=8, max_size=16).map(lambda s: f"T7{s}V5"),
    bb_tail=st.text(alphabet=SECRET_ALPHABET, min_size=8, max_size=16).map(lambda s: f"B6{s}W4"),
    bearer=st.text(alphabet=SECRET_ALPHABET, min_size=10, max_size=20).map(lambda s: f"R5{s}Y2"),
)
def test_server_error_responses_redact_all_secrets(
    short_secret: str,
    extra: str,
    sk_tail: str,
    bb_tail: str,
    bearer: str,
) -> None:
    long_secret = f"{extra}{short_secret}{extra}"
    config = RuntimeConfig(
        browserbase_api_key=long_secret,
        stagehand_model="openai/gpt-5",
        stagehand_model_api_key=short_secret,
    )
    server = StdioServer(config)
    sk_token = f"sk-abcdef{sk_tail}"
    bb_token = f"bb_live_abcd{bb_tail}"
    raw_error = (
        f"boom {long_secret} {short_secret} {sk_token} {bb_token} "
        f"Bearer {bearer} https://example.test?apiKey={long_secret}"
    )

    fake_tools = AsyncMock()
    fake_tools.snapshot = AsyncMock(side_effect=RuntimeError(raw_error))
    server._tools = fake_tools  # type: ignore[assignment]

    response = _run_coro(
        server.handle(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "snapshot", "arguments": {}},
            }
        )
    )
    assert response is not None
    assert response["result"]["isError"] is True
    text = response["result"]["content"][0]["text"]
    assert long_secret not in text
    assert short_secret not in text
    assert sk_tail not in text
    assert bb_tail not in text
    assert bearer not in text

    # Also verify unknown method error sanitizes secrets.
    method_resp = _run_coro(
        server.handle({"jsonrpc": "2.0", "id": 2, "method": f"bad/{long_secret}"})
    )
    assert method_resp is not None
    assert long_secret not in method_resp["error"]["message"]


@given(
    lines=st.lists(
        st.sampled_from(
            [
                "",
                "   ",
                "{invalid json",
                '{"jsonrpc":"2.0","id":1,"method":"ping"}',
                '{"jsonrpc":"2.0","id":null,"method":"ping"}',
                '{"jsonrpc":"2.0","method":"notifications/initialized"}',
                '{"jsonrpc":"2.0","id":NaN,"method":"ping"}',
                '{"jsonrpc":"2.0","id":Infinity,"method":"ping"}',
                "[1, 2, 3]",
                '"just a string"',
                "42",
                "null",
                '{"jsonrpc":"2.0","id":"list","method":"tools/list"}',
            ]
        ),
        min_size=1,
        max_size=15,
    )
)
def test_serve_wire_protocol_strict_json_and_error_codes(lines: list[str]) -> None:
    mp = pytest.MonkeyPatch()
    try:
        stdin = io.StringIO("\n".join(lines) + "\n")
        stdout = io.StringIO()
        mp.setattr(server_module.sys, "stdin", stdin)
        mp.setattr(server_module.sys, "stdout", stdout)
        _run_coro(serve())

        out_lines = [line for line in stdout.getvalue().splitlines() if line]
        expected_codes: list[int | None] = []
        for raw in lines:
            if not raw.strip():
                continue
            if raw in {
                "{invalid json",
                '{"jsonrpc":"2.0","id":NaN,"method":"ping"}',
                '{"jsonrpc":"2.0","id":Infinity,"method":"ping"}',
            }:
                expected_codes.append(-32700)
            elif raw in {"[1, 2, 3]", '"just a string"', "42", "null"}:
                expected_codes.append(-32600)
            elif raw == '{"jsonrpc":"2.0","method":"notifications/initialized"}':
                continue
            else:
                expected_codes.append(None)

        assert len(out_lines) == len(expected_codes)
        for out_line, expected_code in zip(out_lines, expected_codes, strict=True):
            parsed = json.loads(out_line, parse_constant=_reject_nan)
            assert parsed["jsonrpc"] == "2.0"
            if expected_code is None:
                assert "result" in parsed
            else:
                assert parsed["error"]["code"] == expected_code
    finally:
        mp.undo()


async def test_serve_deeply_nested_json_returns_parse_error_without_crashing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    depth = 2000
    deeply_nested = "[" * depth + "]" * depth
    while depth <= 1_000_000:
        try:
            json.loads(deeply_nested)
        except RecursionError:
            break
        depth *= 4
        deeply_nested = "[" * depth + "]" * depth
    else:
        pytest.fail("Could not trigger RecursionError in json.loads")
    follow_up = '{"jsonrpc":"2.0","id":1,"method":"ping"}'
    stdin = io.StringIO(f"{deeply_nested}\n{follow_up}\n")
    stdout = io.StringIO()
    monkeypatch.setattr(server_module.sys, "stdin", stdin)
    monkeypatch.setattr(server_module.sys, "stdout", stdout)

    await serve()

    out_lines = [line for line in stdout.getvalue().splitlines() if line]
    assert len(out_lines) == 2

    first = json.loads(out_lines[0], parse_constant=_reject_nan)
    assert first["jsonrpc"] == "2.0"
    assert first["id"] is None
    assert first["error"]["code"] == -32700

    second = json.loads(out_lines[1], parse_constant=_reject_nan)
    assert second == {"jsonrpc": "2.0", "id": 1, "result": {}}


async def test_concurrent_tools_call_starts_browser_once_and_close_does_not_race(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    start_entered = asyncio.Event()
    allow_start_finish = asyncio.Event()
    starts = 0
    closes = 0

    class FakeTools:
        async def snapshot(self, *, include_iframes: bool = True) -> str:
            _ = include_iframes
            return "- document"

        async def close(self) -> None:
            nonlocal closes
            closes += 1

    async def fake_start(_config: RuntimeConfig | None = None) -> FakeTools:
        nonlocal starts
        starts += 1
        start_entered.set()
        await allow_start_finish.wait()
        return FakeTools()

    monkeypatch.setattr(BrowserTools, "start", fake_start)
    server = StdioServer(RuntimeConfig())

    call1 = asyncio.create_task(
        server.handle(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "snapshot", "arguments": {}},
            }
        )
    )
    call2 = asyncio.create_task(
        server.handle(
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": "snapshot", "arguments": {}},
            }
        )
    )
    await start_entered.wait()
    close_task = asyncio.create_task(server.close())
    await asyncio.sleep(0)
    allow_start_finish.set()

    resp1, resp2, _ = await asyncio.gather(call1, call2, close_task)
    assert resp1 is not None and resp2 is not None
    assert starts == 1
    assert closes == 1
    assert server._tools is None


async def test_server_close_clears_tools_even_when_close_raises() -> None:
    server = StdioServer(RuntimeConfig())
    failing_tools = AsyncMock()
    failing_tools.close = AsyncMock(side_effect=RuntimeError("cleanup boom"))
    server._tools = failing_tools  # type: ignore[assignment]

    with pytest.raises(RuntimeError, match="cleanup boom"):
        await server.close()
    assert server._tools is None
    # Second close must be a clean no-op.
    await server.close()
    assert failing_tools.close.await_count == 1


class StdioServerLifecycleMachine(RuleBasedStateMachine):
    """Stateful verification of StdioServer lazy launch, error recovery, and zero-leak close."""

    def __init__(self) -> None:
        super().__init__()
        self._loop = asyncio.new_event_loop()
        self._mp = pytest.MonkeyPatch()
        self.live_browsers = 0
        self.total_starts = 0
        self.total_closes = 0
        self.start_should_fail = False
        self.close_should_fail = False
        self.secret = "super-secret-bb-key-999999"

        machine = self

        class FakeBrowserTools:
            def __init__(self) -> None:
                self.closed = False

            async def snapshot(self, *, include_iframes: bool = True) -> str:
                return f"tree(iframes={include_iframes})"

            async def screenshot(
                self,
                *,
                full_page: bool | None = None,
                type: str = "png",
                quality: int | float | None = None,
            ) -> tuple[bytes, str]:
                _ = full_page, quality
                return b"IMG", "image/jpeg" if type == "jpeg" else "image/png"

            async def run(
                self,
                *,
                code: str | None = None,
                actions: list[dict[str, Any]] | None = None,
            ) -> object:
                if code == "THROW_SECRET":
                    raise RuntimeError(f"failed with {machine.secret}")
                return {"code": code, "actions": actions}

            async def close(self) -> None:
                if not self.closed:
                    self.closed = True
                    machine.live_browsers -= 1
                    machine.total_closes += 1
                    if machine.close_should_fail:
                        raise RuntimeError("close failure")

        async def fake_start(_config: RuntimeConfig | None = None) -> FakeBrowserTools:
            if machine.start_should_fail:
                raise RuntimeError(f"launch failed with {machine.secret}")
            machine.total_starts += 1
            machine.live_browsers += 1
            return FakeBrowserTools()

        self._mp.setattr(BrowserTools, "start", fake_start)
        self.server = StdioServer(
            RuntimeConfig(provider="browserbase", browserbase_api_key=self.secret)
        )

    def teardown(self) -> None:
        self.close_should_fail = False
        self._loop.run_until_complete(self.server.close())
        assert self.live_browsers == 0
        self._mp.undo()
        self._loop.close()

    @rule(should_fail=st.booleans())
    def set_start_failure(self, should_fail: bool) -> None:
        self.start_should_fail = should_fail

    @rule(should_fail=st.booleans())
    def set_close_failure(self, should_fail: bool) -> None:
        self.close_should_fail = should_fail

    @rule(req_id=VALID_IDS)
    def send_metadata_rpc(self, req_id: object) -> None:
        starts_before = self.total_starts
        resp = self._loop.run_until_complete(
            self.server.handle({"jsonrpc": "2.0", "id": req_id, "method": "tools/list"})
        )
        assert resp is not None
        assert resp["result"]["tools"] == TOOLS
        assert self.total_starts == starts_before
        _assert_strict_json(resp)

    @rule(req_id=VALID_IDS, bad_name=st.sampled_from(["bad", "eval", ""]))
    def send_invalid_tool_call(self, req_id: object, bad_name: str) -> None:
        starts_before = self.total_starts
        resp = self._loop.run_until_complete(
            self.server.handle(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": "tools/call",
                    "params": {"name": bad_name, "arguments": {}},
                }
            )
        )
        assert resp is not None
        assert resp["result"]["isError"] is True
        assert self.total_starts == starts_before
        _assert_strict_json(resp)

    @rule(req_id=VALID_IDS, include_iframes=st.booleans())
    def send_valid_snapshot(self, req_id: object, include_iframes: bool) -> None:
        resp = self._loop.run_until_complete(
            self.server.handle(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": "tools/call",
                    "params": {
                        "name": "snapshot",
                        "arguments": {"includeIframes": include_iframes},
                    },
                }
            )
        )
        assert resp is not None
        _assert_strict_json(resp)
        assert self.secret not in json.dumps(resp)
        if self.server._tools is None and self.start_should_fail:
            assert resp["result"]["isError"] is True
        else:
            assert resp["result"]["content"][0]["text"] == f"tree(iframes={include_iframes})"

    @rule(
        req_id=VALID_IDS,
        image_type=st.sampled_from(["png", "jpeg"]),
        quality=st.one_of(st.none(), st.integers(min_value=0, max_value=100)),
    )
    def send_valid_screenshot(
        self,
        req_id: object,
        image_type: str,
        quality: int | None,
    ) -> None:
        if image_type == "png":
            quality = None
        args: dict[str, Any] = {"type": image_type}
        if quality is not None:
            args["quality"] = quality
        resp = self._loop.run_until_complete(
            self.server.handle(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": "tools/call",
                    "params": {"name": "screenshot", "arguments": args},
                }
            )
        )
        assert resp is not None
        _assert_strict_json(resp)
        if self.server._tools is None and self.start_should_fail:
            assert resp["result"]["isError"] is True
        else:
            img = resp["result"]["content"][1]
            assert base64.b64decode(img["data"]) == b"IMG"
            assert img["mimeType"] == ("image/jpeg" if image_type == "jpeg" else "image/png")

    @rule(req_id=VALID_IDS, trigger_error=st.booleans())
    def send_run(self, req_id: object, trigger_error: bool) -> None:
        code = "THROW_SECRET" if trigger_error else "return 1"
        resp = self._loop.run_until_complete(
            self.server.handle(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": "tools/call",
                    "params": {"name": "run", "arguments": {"code": code}},
                }
            )
        )
        assert resp is not None
        _assert_strict_json(resp)
        assert self.secret not in json.dumps(resp)
        if trigger_error or (self.server._tools is None and self.start_should_fail):
            assert resp["result"]["isError"] is True
        else:
            assert "isError" not in resp["result"]

    @rule()
    def close_server(self) -> None:
        had_tools = self.server._tools is not None
        if had_tools and self.close_should_fail:
            with pytest.raises(RuntimeError, match="close failure"):
                self._loop.run_until_complete(self.server.close())
        else:
            self._loop.run_until_complete(self.server.close())
        assert self.server._tools is None

    @invariant()
    def zero_leaked_browsers(self) -> None:
        expected_live = 1 if self.server._tools is not None else 0
        assert self.live_browsers == expected_live
        assert self.total_starts - self.total_closes == self.live_browsers
        assert math.isfinite(float(self.live_browsers))


TestStdioServerLifecycle = StdioServerLifecycleMachine.TestCase
