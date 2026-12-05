from __future__ import annotations

import asyncio
import base64
import json
import math
from collections.abc import Coroutine
from types import SimpleNamespace
from typing import Any, TypeVar
from unittest.mock import AsyncMock

import pytest
from hypothesis import given
from hypothesis import strategies as st
from hypothesis.stateful import RuleBasedStateMachine, invariant, rule
from stagehand_middleware.facade.tools import StagehandFacadeCleanupError, StagehandFacadeInputError

from stagehand_deepagents import runtime as runtime_module
from stagehand_deepagents.runtime import (
    BrowserTools,
    RuntimeConfig,
    _env_bool,
    stringify_result,
)

JSON_SCALARS: st.SearchStrategy[Any] = (
    st.none()
    | st.booleans()
    | st.integers(min_value=-(10**12), max_value=10**12)
    | st.floats(allow_nan=False, allow_infinity=False, width=64)
    | st.text(max_size=40)
)
JSON_VALUES: st.SearchStrategy[Any] = st.recursive(
    JSON_SCALARS,
    lambda children: (
        st.lists(children, max_size=5) | st.dictionaries(st.text(max_size=20), children, max_size=5)
    ),
    max_leaves=15,
)


T = TypeVar("T")


def _run_coro(coro: Coroutine[object, object, T]) -> T:
    return asyncio.run(coro)


@given(
    raw=st.one_of(
        st.none(),
        st.text(max_size=30).filter(lambda s: "\x00" not in s),
        st.sampled_from(["1", "true", "TRUE", "True", "yes", "YES", "on", "ON", "0", "false", ""]),
    ),
    prefix=st.text(alphabet=" \t\r\n", max_size=3),
    suffix=st.text(alphabet=" \t\r\n", max_size=3),
    default=st.booleans(),
)
def test_env_bool_property(
    raw: str | None,
    prefix: str,
    suffix: str,
    default: bool,
) -> None:
    mp = pytest.MonkeyPatch()
    try:
        key = "STAGEHAND_TEST_ENV_BOOL"
        if raw is None:
            mp.delenv(key, raising=False)
            assert _env_bool(key, default) is default
        else:
            padded = f"{prefix}{raw}{suffix}"
            mp.setenv(key, padded)
            stripped = padded.strip().lower()
            if stripped == "":
                assert _env_bool(key, default) is default
            else:
                assert _env_bool(key, default) is (stripped in {"1", "true", "yes", "on"})
    finally:
        mp.undo()


@given(
    provider=st.text(max_size=25).filter(
        lambda s: s.strip().lower() not in {"local", "browserbase"} and "\x00" not in s
    ),
)
def test_from_env_rejects_invalid_provider(provider: str) -> None:
    mp = pytest.MonkeyPatch()
    try:
        mp.setenv("STAGEHAND_BROWSER", provider)
        mp.delenv("STAGEHAND_MODEL", raising=False)
        mp.delenv("STAGEHAND_MODEL_API_KEY", raising=False)
        with pytest.raises(ValueError, match="STAGEHAND_BROWSER"):
            RuntimeConfig.from_env()
    finally:
        mp.undo()


@given(
    provider=st.sampled_from(["local", "LOCAL", " Local ", "browserbase", "BROWSERBASE"]),
    headless=st.sampled_from(["", "0", "false", "1", "true", "YES", " on "]),
    quiet_wait=st.sampled_from(["", "0", "1", "true", "off"]),
    model=st.one_of(st.none(), st.text(min_size=1, max_size=30).filter(lambda s: "\x00" not in s)),
    model_key=st.one_of(
        st.none(), st.text(min_size=1, max_size=30).filter(lambda s: "\x00" not in s)
    ),
    facade_root=st.one_of(
        st.none(), st.text(min_size=1, max_size=30).filter(lambda s: "\x00" not in s)
    ),
    legacy_root=st.one_of(
        st.none(), st.text(min_size=1, max_size=30).filter(lambda s: "\x00" not in s)
    ),
)
def test_from_env_valid_and_model_key_invariant(
    provider: str,
    headless: str,
    quiet_wait: str,
    model: str | None,
    model_key: str | None,
    facade_root: str | None,
    legacy_root: str | None,
) -> None:
    mp = pytest.MonkeyPatch()
    try:
        mp.setenv("STAGEHAND_BROWSER", provider)
        mp.setenv("STAGEHAND_HEADLESS", headless)
        mp.setenv("STAGEHAND_FACADE_QUIET_WAIT", quiet_wait)
        if model is None:
            mp.delenv("STAGEHAND_MODEL", raising=False)
        else:
            mp.setenv("STAGEHAND_MODEL", model)
        if model_key is None:
            mp.delenv("STAGEHAND_MODEL_API_KEY", raising=False)
        else:
            mp.setenv("STAGEHAND_MODEL_API_KEY", model_key)
        if facade_root is None:
            mp.delenv("STAGEHAND_FACADE_ARTIFACT_ROOT", raising=False)
        else:
            mp.setenv("STAGEHAND_FACADE_ARTIFACT_ROOT", facade_root)
        if legacy_root is None:
            mp.delenv("STAGEHAND_ARTIFACT_ROOT", raising=False)
        else:
            mp.setenv("STAGEHAND_ARTIFACT_ROOT", legacy_root)

        if model_key and not model:
            with pytest.raises(ValueError, match="requires STAGEHAND_MODEL"):
                RuntimeConfig.from_env()
        else:
            cfg = RuntimeConfig.from_env()
            assert cfg.provider == provider.strip().lower()
            assert cfg.artifact_root == (facade_root or legacy_root or None)
    finally:
        mp.undo()


@given(
    invalid_provider=st.text(max_size=20).filter(lambda s: s not in {"local", "browserbase"}),
)
def test_start_rejects_invalid_direct_provider_without_launching(invalid_provider: str) -> None:
    mp = pytest.MonkeyPatch()
    try:
        local_launch = AsyncMock()
        bb_launch = AsyncMock()
        mp.setattr(runtime_module, "local_browser", SimpleNamespace(launch=local_launch))
        mp.setattr(runtime_module, "browserbase", SimpleNamespace(launch=bb_launch))
        cfg = RuntimeConfig(provider=invalid_provider)  # type: ignore[arg-type]
        with pytest.raises(ValueError, match="STAGEHAND_BROWSER"):
            _run_coro(BrowserTools.start(cfg))
        local_launch.assert_not_awaited()
        bb_launch.assert_not_awaited()
    finally:
        mp.undo()


@given(
    bad_key=st.one_of(st.none(), st.text(alphabet=" \t\r\n", max_size=8)),
)
def test_start_browserbase_rejects_empty_or_blank_api_key(bad_key: str | None) -> None:
    mp = pytest.MonkeyPatch()
    try:
        bb_launch = AsyncMock()
        mp.setattr(runtime_module, "browserbase", SimpleNamespace(launch=bb_launch))
        cfg = RuntimeConfig(provider="browserbase", browserbase_api_key=bad_key)
        with pytest.raises(ValueError, match="BROWSERBASE_API_KEY"):
            _run_coro(BrowserTools.start(cfg))
        bb_launch.assert_not_awaited()
    finally:
        mp.undo()


@given(
    model_key=st.text(min_size=1, max_size=30),
)
def test_start_rejects_direct_model_key_without_model(model_key: str) -> None:
    mp = pytest.MonkeyPatch()
    try:
        local_launch = AsyncMock()
        mp.setattr(runtime_module, "local_browser", SimpleNamespace(launch=local_launch))
        cfg = RuntimeConfig(
            provider="local", stagehand_model=None, stagehand_model_api_key=model_key
        )
        with pytest.raises(ValueError, match="STAGEHAND_MODEL"):
            _run_coro(BrowserTools.start(cfg))
        local_launch.assert_not_awaited()
    finally:
        mp.undo()


@given(
    fail_stage=st.sampled_from(["stagehand_create", "start_url_goto"]),
    provider=st.sampled_from(["local", "browserbase"]),
    error_text=st.text(min_size=1, max_size=30),
)
def test_start_cleans_up_resources_on_init_failure(
    fail_stage: str,
    provider: str,
    error_text: str,
) -> None:
    mp = pytest.MonkeyPatch()
    try:
        events: list[str] = []
        page = SimpleNamespace(
            goto=AsyncMock(
                side_effect=RuntimeError(error_text) if fail_stage == "start_url_goto" else None
            )
        )
        context = SimpleNamespace(
            active_page=AsyncMock(return_value=page),
            new_page=AsyncMock(return_value=page),
        )
        browser = SimpleNamespace(
            context=context,
            close=AsyncMock(side_effect=lambda: events.append("browser.close")),
        )
        stagehand = SimpleNamespace(
            browser=browser,
            close=AsyncMock(side_effect=lambda: events.append("stagehand.close")),
        )

        async def create_stagehand(**_kwargs: object) -> object:
            if fail_stage == "stagehand_create":
                raise RuntimeError(error_text)
            return stagehand

        mp.setattr(
            runtime_module,
            "local_browser",
            SimpleNamespace(launch=AsyncMock(return_value=browser)),
        )
        mp.setattr(
            runtime_module,
            "browserbase",
            SimpleNamespace(launch=AsyncMock(return_value=browser)),
        )
        mp.setattr(runtime_module.Stagehand, "create", AsyncMock(side_effect=create_stagehand))

        cfg = RuntimeConfig(
            provider=provider,  # type: ignore[arg-type]
            browserbase_api_key="bb-test-key" if provider == "browserbase" else None,
            start_url="https://example.test/" if fail_stage == "start_url_goto" else None,
        )
        with pytest.raises(RuntimeError):
            _run_coro(BrowserTools.start(cfg))

        if fail_stage == "stagehand_create":
            assert events == ["browser.close"]
        else:
            assert events == ["stagehand.close", "browser.close"]
    finally:
        mp.undo()


@given(
    quality=st.one_of(
        st.booleans(),
        st.text(max_size=10),
        st.lists(st.integers(), max_size=3),
        st.dictionaries(st.text(max_size=5), st.integers(), max_size=2),
    ),
    image_type=st.sampled_from(["png", "jpeg"]),
)
def test_screenshot_rejects_bool_and_non_numeric_quality(
    quality: object,
    image_type: str,
) -> None:
    tools = BrowserTools(stagehand=AsyncMock(), browser=AsyncMock(), config=RuntimeConfig())
    tools._facade = SimpleNamespace(screenshot=AsyncMock())  # type: ignore[assignment]
    with pytest.raises(TypeError, match="quality"):
        _run_coro(tools.screenshot(type=image_type, quality=quality))  # type: ignore[arg-type]
    tools._facade.screenshot.assert_not_awaited()  # type: ignore[attr-defined]


@given(
    quality=st.one_of(
        st.floats(allow_nan=True, allow_infinity=True).filter(
            lambda x: not math.isfinite(x) or x < 0 or x > 100
        ),
        st.integers(max_value=-1),
        st.integers(min_value=101),
    ),
    image_type=st.sampled_from(["png", "jpeg"]),
)
def test_screenshot_rejects_out_of_range_or_non_finite_quality(
    quality: int | float,
    image_type: str,
) -> None:
    tools = BrowserTools(stagehand=AsyncMock(), browser=AsyncMock(), config=RuntimeConfig())
    tools._facade = SimpleNamespace(screenshot=AsyncMock())  # type: ignore[assignment]
    with pytest.raises(ValueError, match="quality"):
        _run_coro(tools.screenshot(type=image_type, quality=quality))  # type: ignore[arg-type]
    tools._facade.screenshot.assert_not_awaited()  # type: ignore[attr-defined]


@given(
    quality=st.one_of(
        st.integers(min_value=0, max_value=100),
        st.floats(min_value=0.0, max_value=100.0, allow_nan=False, allow_infinity=False),
    ),
)
def test_screenshot_rejects_quality_for_png(quality: int | float) -> None:
    tools = BrowserTools(stagehand=AsyncMock(), browser=AsyncMock(), config=RuntimeConfig())
    tools._facade = SimpleNamespace(screenshot=AsyncMock())  # type: ignore[assignment]
    with pytest.raises(ValueError, match="jpeg"):
        _run_coro(tools.screenshot(type="png", quality=quality))
    tools._facade.screenshot.assert_not_awaited()  # type: ignore[attr-defined]


@given(
    bad_type=st.text(max_size=20).filter(lambda s: s not in {"png", "jpeg"}),
)
def test_screenshot_rejects_invalid_image_type(bad_type: str) -> None:
    tools = BrowserTools(stagehand=AsyncMock(), browser=AsyncMock(), config=RuntimeConfig())
    tools._facade = SimpleNamespace(screenshot=AsyncMock())  # type: ignore[assignment]
    with pytest.raises(ValueError, match="png or jpeg"):
        _run_coro(tools.screenshot(type=bad_type))  # type: ignore[arg-type]
    tools._facade.screenshot.assert_not_awaited()  # type: ignore[attr-defined]


@given(
    bad_full_page=st.one_of(
        st.integers(), st.text(max_size=10), st.lists(st.booleans(), max_size=2)
    ),
)
def test_screenshot_rejects_non_bool_full_page(bad_full_page: object) -> None:
    tools = BrowserTools(stagehand=AsyncMock(), browser=AsyncMock(), config=RuntimeConfig())
    tools._facade = SimpleNamespace(screenshot=AsyncMock())  # type: ignore[assignment]
    with pytest.raises(TypeError, match="full_page"):
        _run_coro(tools.screenshot(full_page=bad_full_page))  # type: ignore[arg-type]
    tools._facade.screenshot.assert_not_awaited()  # type: ignore[attr-defined]


@given(
    payload=st.binary(min_size=0, max_size=256),
    full_page=st.one_of(st.none(), st.booleans()),
    image_type=st.sampled_from(["png", "jpeg"]),
    quality=st.one_of(
        st.none(),
        st.integers(min_value=0, max_value=100),
        st.floats(min_value=0.0, max_value=100.0, allow_nan=False, allow_infinity=False),
    ),
)
def test_screenshot_valid_roundtrip(
    payload: bytes,
    full_page: bool | None,
    image_type: str,
    quality: int | float | None,
) -> None:
    if image_type == "png":
        quality = None
    mime = "image/jpeg" if image_type == "jpeg" else "image/png"
    b64 = base64.b64encode(payload).decode("ascii")
    tools = BrowserTools(stagehand=AsyncMock(), browser=AsyncMock(), config=RuntimeConfig())
    tools._facade = SimpleNamespace(  # type: ignore[assignment]
        screenshot=AsyncMock(return_value={"data": b64, "mimeType": mime})
    )
    decoded, returned_mime = _run_coro(
        tools.screenshot(
            full_page=full_page,
            type=image_type,  # type: ignore[arg-type]
            quality=quality,
        )
    )
    assert decoded == payload
    assert returned_mime == mime


@given(value=JSON_VALUES)
def test_stringify_result_json_roundtrip(value: object) -> None:
    out = stringify_result(value)
    assert isinstance(out, str)
    if isinstance(value, str):
        assert out == value
    elif value is None:
        assert out == "null"
    else:
        parsed = json.loads(out)
        assert parsed == value


@given(
    weird=st.one_of(
        st.floats(allow_nan=True, allow_infinity=True).filter(lambda x: not math.isfinite(x)),
        st.sets(st.integers(), max_size=5),
        st.binary(max_size=20),
        st.tuples(st.floats(allow_nan=True, allow_infinity=True)),
    )
)
def test_stringify_result_never_crashes_on_non_json_values(weird: object) -> None:
    out = stringify_result(weird)
    assert isinstance(out, str)


def test_stringify_result_handles_circular_reference() -> None:
    circular: dict[str, Any] = {}
    circular["self"] = circular
    out = stringify_result(circular)
    assert isinstance(out, str)


class BrowserToolsLifecycleMachine(RuleBasedStateMachine):
    """Stateful model verifying BrowserTools close ordering, idempotence, and post-close guards."""

    def __init__(self) -> None:
        super().__init__()
        self._loop = asyncio.new_event_loop()
        self.events: list[str] = []
        self.stagehand_close_calls = 0
        self.browser_close_calls = 0
        self.stagehand_close_fails = False
        self.browser_close_fails = False
        self.closed = False
        self.close_failed = False

        self.page = SimpleNamespace(
            page_id="page-1",
            snapshot=AsyncMock(
                return_value=SimpleNamespace(formatted_tree="- document", xpath_map={})
            ),
            url=AsyncMock(return_value="https://example.test/"),
            screenshot=AsyncMock(return_value=b"\x89PNG\r\n\x1a\nfake"),
        )
        self.context = SimpleNamespace(
            active_page=AsyncMock(return_value=self.page),
            pages=AsyncMock(return_value=[self.page]),
            new_page=AsyncMock(return_value=self.page),
            set_active_page=AsyncMock(),
        )
        self.browser = SimpleNamespace(
            context=self.context,
            close=self._browser_close,
        )
        self.stagehand = SimpleNamespace(
            browser=self.browser,
            close=self._stagehand_close,
            experimental_batch=AsyncMock(
                return_value={
                    "__stagehandPlaywrightCompat": True,
                    "closeRequested": False,
                    "batchRuntimeMs": 1,
                    "telemetry": {},
                    "artifacts": [],
                    "value": "ok",
                }
            ),
        )
        self.tools = BrowserTools(
            stagehand=self.stagehand,  # type: ignore[arg-type]
            browser=self.browser,  # type: ignore[arg-type]
            config=RuntimeConfig(),
        )

    async def _stagehand_close(self) -> None:
        self.stagehand_close_calls += 1
        self.events.append("stagehand.close")
        if self.stagehand_close_fails:
            raise RuntimeError("stagehand close failed")

    async def _browser_close(self) -> None:
        self.browser_close_calls += 1
        self.events.append("browser.close")
        if self.browser_close_fails:
            raise RuntimeError("browser close failed")

    def teardown(self) -> None:
        self._loop.close()

    @rule(stagehand_fails=st.booleans(), browser_fails=st.booleans())
    def configure_close_failures(self, stagehand_fails: bool, browser_fails: bool) -> None:
        if not self.closed:
            self.stagehand_close_fails = stagehand_fails
            self.browser_close_fails = browser_fails

    @rule(include_iframes=st.booleans())
    def call_snapshot(self, include_iframes: bool) -> None:
        if self.closed:
            with pytest.raises(StagehandFacadeInputError):
                self._loop.run_until_complete(self.tools.snapshot(include_iframes=include_iframes))
        else:
            tree = self._loop.run_until_complete(
                self.tools.snapshot(include_iframes=include_iframes)
            )
            assert tree == "- document"

    @rule(
        full_page=st.one_of(st.none(), st.booleans()),
        image_type=st.sampled_from(["png", "jpeg"]),
        quality=st.one_of(st.none(), st.integers(min_value=0, max_value=100)),
    )
    def call_screenshot(
        self,
        full_page: bool | None,
        image_type: str,
        quality: int | None,
    ) -> None:
        if image_type == "png" and quality is not None:
            with pytest.raises(ValueError, match="jpeg"):
                self._loop.run_until_complete(
                    self.tools.screenshot(
                        full_page=full_page,
                        type=image_type,  # type: ignore[arg-type]
                        quality=quality,
                    )
                )
            return
        if self.closed:
            with pytest.raises(StagehandFacadeInputError):
                self._loop.run_until_complete(
                    self.tools.screenshot(
                        full_page=full_page,
                        type=image_type,  # type: ignore[arg-type]
                        quality=quality,
                    )
                )
        else:
            raw, mime = self._loop.run_until_complete(
                self.tools.screenshot(
                    full_page=full_page,
                    type=image_type,  # type: ignore[arg-type]
                    quality=quality,
                )
            )
            assert raw == b"\x89PNG\r\n\x1a\nfake"
            assert mime == ("image/jpeg" if image_type == "jpeg" else "image/png")

    @rule()
    def call_active_page(self) -> None:
        if self.closed:
            with pytest.raises(RuntimeError, match="closed"):
                self._loop.run_until_complete(self.tools._active_page())
        else:
            page = self._loop.run_until_complete(self.tools._active_page())
            assert page is self.page

    @rule()
    def agent_triggered_close_via_run(self) -> None:
        self.stagehand.experimental_batch = AsyncMock(
            return_value={
                "__stagehandPlaywrightCompat": True,
                "closeRequested": True,
                "batchRuntimeMs": 1,
                "telemetry": {},
                "artifacts": [],
                "value": "closing",
            }
        )
        if self.closed:
            with pytest.raises(StagehandFacadeInputError):
                self._loop.run_until_complete(self.tools.run(code="await browser.close()"))
            return
        will_fail = self.stagehand_close_fails or self.browser_close_fails
        if will_fail:
            with pytest.raises(StagehandFacadeCleanupError):
                self._loop.run_until_complete(self.tools.run(code="await browser.close()"))
            self.close_failed = True
        else:
            result = self._loop.run_until_complete(self.tools.run(code="await browser.close()"))
            assert result == "closing"
        self.closed = True

    @rule()
    def close_tools(self) -> None:
        will_fail = (
            self.close_failed
            if self.closed
            else (self.stagehand_close_fails or self.browser_close_fails)
        )
        if will_fail:
            with pytest.raises(StagehandFacadeCleanupError):
                self._loop.run_until_complete(self.tools.close())
            self.close_failed = True
        else:
            self._loop.run_until_complete(self.tools.close())
        self.closed = True

    @invariant()
    def shutdown_order_and_idempotence(self) -> None:
        assert self.stagehand_close_calls <= 1
        assert self.browser_close_calls <= 1
        if self.closed:
            assert self.events == ["stagehand.close", "browser.close"]
            assert self.tools._closed is True
        else:
            assert self.events == []
            assert self.tools._closed is False


TestBrowserToolsLifecycle = BrowserToolsLifecycleMachine.TestCase
