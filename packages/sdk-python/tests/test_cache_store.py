from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any, cast

import pytest

from stagehand import FileCacheStore, MemoryCacheStore, Stagehand
from stagehand._generated import models
from stagehand.cache_store import CacheStore, CacheStoreEntry, cache_key_for, serve_cache_request

from .test_browserbase_rpc import _reply, _result, _stagehand_browser, _Transport

_KEY_CASES = json.loads(
    (Path(__file__).parents[3] / "tests/fixtures/client-cache-keys.json").read_text()
)


def _body(
    method: str,
    *,
    url: str = "https://example.com/",
    names: tuple[str, ...] = ("Submit",),
    instruction: str = "click submit",
    threshold: int | None = None,
    value: object = None,
    llm_usage: dict[str, int] | None = None,
) -> str:
    options: dict[str, object] = {"timeout": 1000}
    if threshold is not None:
        options["cacheThreshold"] = threshold
    request: dict[str, object] = {
        "method": method,
        "sessionId": "client-cache-store",
        "url": url,
        "cdpTree": {
            "rootFrameId": "frame-1",
            "frames": [
                {
                    "frameId": "frame-1",
                    "axNodes": [
                        {
                            "nodeId": str(index),
                            "ignored": False,
                            "role": {"type": "role", "value": "button"},
                            "name": {"type": "computedString", "value": name},
                        }
                        for index, name in enumerate(names)
                    ],
                }
            ],
        },
        "data": {"instruction": instruction, "options": options},
    }
    if value is not None:
        request["value"] = value
    if llm_usage is not None:
        request["llmUsage"] = llm_usage
    return json.dumps(request)


async def _call(
    store: CacheStore, operation: str, body: str, *, now: float = 1_000
) -> dict[str, Any]:
    result = await serve_cache_request(
        store,
        models.BrowserbaseRequestParams(
            operation=models.Operation(operation),
            headers={"content-type": "application/json"},
            body=body,
        ),
        now=lambda: now,
    )
    response = result.root
    assert isinstance(response, models.BrowserbaseHttpResponse)
    assert response.status == 200
    return cast(dict[str, Any], json.loads(response.body))


@pytest.mark.parametrize("name", sorted(_KEY_CASES))
def test_cache_keys_match_the_typescript_sdk(name: str) -> None:
    case = _KEY_CASES[name]
    assert cache_key_for(case["request"]) == case["key"]


async def test_miss_store_then_hit_with_age_and_token_savings() -> None:
    store = MemoryCacheStore()
    miss = await _call(store, "cache.get", _body("extract"))
    assert miss["success"] is True
    assert miss["data"] == {
        "cacheKey": miss["data"]["cacheKey"],
        "hit": False,
        "missReason": "not_found",
        "threshold": 1,
    }

    written = await _call(
        store,
        "cache.set",
        _body(
            "extract",
            value={"title": "Hello"},
            llm_usage={"inputTokens": 900, "outputTokens": 40},
        ),
    )
    assert written["data"] == {"cacheKey": miss["data"]["cacheKey"], "written": True}

    hit = await _call(store, "cache.get", _body("extract"), now=3_500)
    assert hit["data"] == {
        "cacheKey": miss["data"]["cacheKey"],
        "hit": True,
        "value": {"title": "Hello"},
        "hitCount": 1,
        "threshold": 1,
        "ageMs": 2_500,
        "tokensSaved": {"input": 900, "output": 40, "total": 940},
    }


async def test_threshold_counts_identical_values() -> None:
    store = MemoryCacheStore()
    first = [{"selector": "xpath=/a"}]
    second = [{"selector": "xpath=/b"}]

    await _call(store, "cache.set", _body("observe", threshold=2, value=first))
    data = (await _call(store, "cache.get", _body("observe", threshold=2)))["data"]
    assert data["missReason"] == "threshold"
    assert data["hitCount"] == 1

    await _call(store, "cache.set", _body("observe", threshold=2, value=second))
    assert (await _call(store, "cache.get", _body("observe", threshold=2)))["data"]["hitCount"] == 1

    await _call(store, "cache.set", _body("observe", threshold=2, value=second))
    data = (await _call(store, "cache.get", _body("observe", threshold=2)))["data"]
    assert data["hit"] is True
    assert data["value"] == second


async def test_observe_and_extract_keys_cover_page_text_but_act_does_not() -> None:
    store = MemoryCacheStore()
    for method in ("act", "observe", "extract"):
        await _call(store, "cache.set", _body(method, value=[{"selector": "xpath=/a"}]))
    changed = ("Submit", "New banner")
    hits = {
        method: (await _call(store, "cache.get", _body(method, names=changed)))["data"]["hit"]
        for method in ("act", "observe", "extract")
    }
    assert hits == {"act": True, "observe": False, "extract": False}


async def test_empty_values_are_not_written() -> None:
    writes: list[str] = []

    class Store:
        def get(self, key: str) -> CacheStoreEntry | None:
            return None

        def set(self, key: str, entry: CacheStoreEntry) -> None:
            writes.append(key)

    data = (await _call(Store(), "cache.set", _body("observe", value=[])))["data"]
    assert data["written"] is False
    assert data["skippedReason"] == "empty_array"
    assert writes == []


async def test_failing_store_reports_the_error_envelope() -> None:
    class Store:
        async def get(self, key: str) -> CacheStoreEntry | None:
            raise ConnectionError("redis is down")

        async def set(self, key: str, entry: CacheStoreEntry) -> None:
            pass

    assert await _call(Store(), "cache.get", _body("act")) == {
        "success": False,
        "message": "Cache store failed: redis is down",
    }


async def test_file_store_persists_and_overwrites_unreadable_entries(tmp_path: Path) -> None:
    directory = tmp_path / "nested" / "cache"
    await _call(FileCacheStore(directory), "cache.set", _body("extract", value={"a": 1}))
    hit = await _call(FileCacheStore(directory), "cache.get", _body("extract"))
    assert hit["data"]["value"] == {"a": 1}
    key = hit["data"]["cacheKey"]
    assert [path.name for path in directory.iterdir()] == [f"{key}.json"]

    (directory / f"{key}.json").write_text("{not json")
    store = FileCacheStore(directory)
    assert (await _call(store, "cache.get", _body("extract")))["data"]["hit"] is False
    await _call(store, "cache.set", _body("extract", value={"a": 2}))
    assert (await _call(store, "cache.get", _body("extract")))["data"]["value"] == {"a": 2}


async def test_file_store_rejects_keys_that_are_not_digests(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="Invalid cache key"):
        await FileCacheStore(tmp_path).get("../escape")


def test_memory_store_returns_copies() -> None:
    store = MemoryCacheStore()
    entry: CacheStoreEntry = {
        "method": "extract",
        "url": "https://example.com/",
        "value": {"items": [1]},
        "count": 1,
        "createdAt": 1,
        "updatedAt": 1,
    }
    store.set("key", entry)
    entry["value"]["items"].append(2)
    stored = store.get("key")
    assert stored is not None
    stored["value"]["items"].append(3)
    assert cast(CacheStoreEntry, store.get("key"))["value"] == {"items": [1]}


async def test_stagehand_serves_cache_requests_from_the_client_store() -> None:
    transport = _Transport()
    browser = _stagehand_browser(transport, api_key="key", session_id=None)
    store = MemoryCacheStore()
    creating = asyncio.create_task(Stagehand.create(browser=browser, cache_store=store))
    init = await transport.response()
    params = cast(dict[str, object], init["params"])
    assert params["cache_store"] == "client"
    assert "browserbase" not in params

    transport.request(100, operation=models.Operation.cache_get, body=_body("extract"))
    result = _result(await transport.response())
    assert isinstance(result, models.BrowserbaseHttpResponse)
    assert json.loads(result.body)["data"]["missReason"] == "not_found"

    _reply(transport, init, {"initialized": True, "pages": []})
    stagehand = await asyncio.wait_for(creating, 2)
    closing = asyncio.create_task(stagehand.close())
    _reply(transport, await transport.response(), {"closed": True})
    await asyncio.wait_for(closing, 2)
    await browser.close()


async def test_create_rejects_a_store_without_get_and_set() -> None:
    transport = _Transport()
    browser = _stagehand_browser(transport, api_key=None, session_id=None)
    with pytest.raises(ValueError, match="cache_store"):
        await Stagehand.create(browser=browser, cache_store=cast(CacheStore, object()))
    await browser.close()
