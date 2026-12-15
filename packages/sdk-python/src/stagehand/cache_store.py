"""Client-side storage for act/observe/extract cache entries."""

from __future__ import annotations

import asyncio
import copy
import hashlib
import inspect
import json
import os
import re
import tempfile
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any, Literal, NotRequired, Protocol, TypedDict, TypeVar, cast, runtime_checkable

from ._generated.models import (
    BrowserbaseHttpResponse,
    BrowserbaseRequestParams,
    BrowserbaseRequestResult,
    Operation,
)

CacheStoreMethod = Literal["act", "observe", "extract"]

_T = TypeVar("_T")

_METHODS: frozenset[str] = frozenset({"act", "observe", "extract"})
_KEY_PATTERN = re.compile(r"[0-9a-f]{64}")


class CacheStoreTokens(TypedDict):
    input: int | float
    output: int | float


class CacheStoreEntry(TypedDict):
    """One cached act/observe/extract result.

    Keys match the TypeScript SDK, so both SDKs can share one store.
    """

    method: CacheStoreMethod
    url: str
    value: Any
    count: int
    """Times this same value was written for the key. A cache threshold is compared with it."""
    createdAt: int | float
    """When this value was first written, in milliseconds since the epoch."""
    updatedAt: int | float
    """When this value was last written, in milliseconds since the epoch."""
    tokens: NotRequired[CacheStoreTokens]
    """LLM tokens the uncached call used; reported as tokens saved on a hit."""


@runtime_checkable
class CacheStore(Protocol):
    """Storage for cache entries that the Stagehand client keeps itself.

    It replaces the Browserbase server-side cache. Keys are hex digests, so a store can use them
    as file names or Redis keys as they are. Either method may be a coroutine function.
    """

    def get(self, key: str) -> CacheStoreEntry | None | Awaitable[CacheStoreEntry | None]: ...

    def set(self, key: str, entry: CacheStoreEntry) -> None | Awaitable[None]: ...


class MemoryCacheStore:
    """Keeps cache entries in memory for the life of the process."""

    def __init__(self) -> None:
        self._entries: dict[str, CacheStoreEntry] = {}

    def get(self, key: str) -> CacheStoreEntry | None:
        entry = self._entries.get(key)
        return None if entry is None else copy.deepcopy(entry)

    def set(self, key: str, entry: CacheStoreEntry) -> None:
        self._entries[key] = copy.deepcopy(entry)


class FileCacheStore:
    """Keeps each cache entry as a JSON file in one directory, so entries survive across runs."""

    def __init__(self, directory: str | os.PathLike[str]) -> None:
        if not isinstance(directory, (str, os.PathLike)) or not os.fspath(directory):
            raise TypeError("FileCacheStore requires a directory path")
        self.directory = Path(directory).resolve()

    async def get(self, key: str) -> CacheStoreEntry | None:
        return await asyncio.to_thread(self._read, self._file(key))

    async def set(self, key: str, entry: CacheStoreEntry) -> None:
        await asyncio.to_thread(self._write, self._file(key), entry)

    def _file(self, key: str) -> Path:
        if not isinstance(key, str) or _KEY_PATTERN.fullmatch(key) is None:
            raise ValueError("Invalid cache key")
        return self.directory / f"{key}.json"

    @staticmethod
    def _read(file: Path) -> CacheStoreEntry | None:
        try:
            text = file.read_text(encoding="utf-8")
        except FileNotFoundError:
            return None
        try:
            entry = json.loads(text)
        except ValueError:
            return None
        return entry if _is_entry(entry) else None

    def _write(self, file: Path, entry: CacheStoreEntry) -> None:
        self.directory.mkdir(parents=True, exist_ok=True)
        # Write a sibling file and rename it, so a reader never sees a partial entry.
        descriptor, temporary = tempfile.mkstemp(
            dir=self.directory, prefix=f"{file.name}.", suffix=".tmp"
        )
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                json.dump(entry, handle, ensure_ascii=False, allow_nan=False)
            os.replace(temporary, file)
        except BaseException:
            Path(temporary).unlink(missing_ok=True)
            raise


async def serve_cache_request(
    store: CacheStore,
    params: BrowserbaseRequestParams,
    *,
    now: Callable[[], float] = lambda: time.time_ns() // 1_000_000,
) -> BrowserbaseRequestResult:
    """Answer a cache.get or cache.set operation from the extension with ``store``.

    The response uses the same envelope as the Browserbase cache API.
    """
    envelope: dict[str, object]
    try:
        if params.operation is Operation.gateway_responses:
            raise ValueError("A cache store cannot serve gateway.responses")
        request = _parse_request(json.loads(params.body))
        if params.operation is Operation.cache_get:
            data = await _read_entry(store, request, now())
        else:
            data = await _write_entry(store, request, now())
        envelope = {"success": True, "data": data}
    except Exception as error:
        envelope = {"success": False, "message": f"Cache store failed: {error}"}
    return BrowserbaseRequestResult(
        root=BrowserbaseHttpResponse(
            type="response",
            status=200,
            status_text="OK",
            headers={"content-type": "application/json"},
            body=json.dumps(envelope, ensure_ascii=False, separators=(",", ":")),
        )
    )


def cache_key_for(request: dict[str, Any]) -> str:
    """Return the cache key for a parsed cache request.

    The key covers the method, the page URL and the request fields that the extension marks as
    part of the cache key. The threshold is left out, so changing it keeps the entry. observe and
    extract also cover the text of the page's accessibility tree, because their cached value is
    returned as is. act leaves the tree out: a cached action is replayed on the live page, and a
    replay that fails falls back to a fresh act. The key matches the TypeScript SDK.
    """
    data = dict(request["data"])
    options = data.pop("options", None)
    key_options = {
        name: value
        for name, value in (options if isinstance(options, dict) else {}).items()
        if name != "cacheThreshold"
    }
    material: dict[str, object] = {
        "version": 1,
        "method": request["method"],
        "url": request["url"],
        "data": {**data, "options": key_options},
    }
    if request["method"] != "act":
        material["page"] = _page_fingerprint(request["cdpTree"])
    return hashlib.sha256(_stable_json(material).encode("utf-8")).hexdigest()


async def _read_entry(store: CacheStore, request: dict[str, Any], now: float) -> dict[str, object]:
    cache_key = cache_key_for(request)
    threshold = _threshold(request)
    entry = await _call(store.get(cache_key))
    if entry is None or entry.get("method") != request["method"]:
        return {
            "cacheKey": cache_key,
            "hit": False,
            "missReason": "not_found",
            "threshold": threshold,
        }
    if entry["count"] < threshold:
        return {
            "cacheKey": cache_key,
            "hit": False,
            "missReason": "threshold",
            "hitCount": entry["count"],
            "threshold": threshold,
        }
    result: dict[str, object] = {
        "cacheKey": cache_key,
        "hit": True,
        "value": entry["value"],
        "hitCount": entry["count"],
        "threshold": threshold,
        "ageMs": max(0, now - entry["createdAt"]),
    }
    tokens = entry.get("tokens")
    if tokens is not None:
        result["tokensSaved"] = {
            "input": tokens["input"],
            "output": tokens["output"],
            "total": tokens["input"] + tokens["output"],
        }
    return result


async def _write_entry(store: CacheStore, request: dict[str, Any], now: float) -> dict[str, object]:
    cache_key = cache_key_for(request)
    value = request.get("value")
    if value is None:
        return {"cacheKey": cache_key, "written": False, "skippedReason": "empty_value"}
    if isinstance(value, list) and not value:
        return {"cacheKey": cache_key, "written": False, "skippedReason": "empty_array"}
    existing = await _call(store.get(cache_key))
    repeated = (
        existing is not None
        and existing.get("method") == request["method"]
        and _stable_json(existing.get("value")) == _stable_json(value)
    )
    entry: CacheStoreEntry = {
        "method": request["method"],
        "url": request["url"],
        "value": value,
        "count": existing["count"] + 1 if repeated and existing is not None else 1,
        "createdAt": existing["createdAt"] if repeated and existing is not None else now,
        "updatedAt": now,
    }
    usage = request.get("llmUsage")
    if isinstance(usage, dict):
        entry["tokens"] = {
            "input": usage.get("inputTokens") or 0,
            "output": usage.get("outputTokens") or 0,
        }
    await _call(store.set(cache_key, entry))
    return {"cacheKey": cache_key, "written": True}


async def _call(result: _T | Awaitable[_T]) -> _T:
    if inspect.isawaitable(result):
        return await cast(Awaitable[_T], result)
    return cast(_T, result)


def _parse_request(request: object) -> dict[str, Any]:
    if not isinstance(request, dict):
        raise ValueError("cache request must be an object")
    if request.get("method") not in _METHODS:
        raise ValueError("cache request has an unknown method")
    if not isinstance(request.get("url"), str) or not request["url"]:
        raise ValueError("cache request requires a url")
    if not isinstance(request.get("data"), dict):
        raise ValueError("cache request requires data")
    tree = request.get("cdpTree")
    if not isinstance(tree, dict) or not isinstance(tree.get("frames"), list):
        raise ValueError("cache request requires a cdpTree")
    return request


def _threshold(request: dict[str, Any]) -> int:
    options = request["data"].get("options")
    threshold = options.get("cacheThreshold") if isinstance(options, dict) else None
    if isinstance(threshold, int) and not isinstance(threshold, bool) and threshold > 0:
        return threshold
    return 1


def _page_fingerprint(tree: dict[str, Any]) -> str:
    # Frame and node IDs change between sessions, so only the visible role, name and value count.
    digest = hashlib.sha256()
    for frame in tree["frames"]:
        digest.update(b"\x00frame")
        for node in frame.get("axNodes", []):
            if node.get("ignored"):
                continue
            digest.update(
                _stable_json([
                    _ax_value(node, "role"),
                    _ax_value(node, "name"),
                    _ax_value(node, "value"),
                ]).encode("utf-8")
            )
    return digest.hexdigest()


def _ax_value(node: dict[str, Any], field: str) -> object:
    value = node.get(field)
    return value.get("value") if isinstance(value, dict) else None


def _stable_json(value: object) -> str:
    # Matches JSON.stringify over recursively sorted keys in the TypeScript SDK.
    return json.dumps(
        value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False
    )


def _is_entry(entry: object) -> bool:
    return bool(
        isinstance(entry, dict)
        and entry.get("method") in _METHODS
        and isinstance(entry.get("url"), str)
        and "value" in entry
        and isinstance(entry.get("count"), int)
        and entry["count"] > 0
        and isinstance(entry.get("createdAt"), (int, float))
        and isinstance(entry.get("updatedAt"), (int, float))
    )


__all__ = [
    "CacheStore",
    "CacheStoreEntry",
    "CacheStoreMethod",
    "CacheStoreTokens",
    "FileCacheStore",
    "MemoryCacheStore",
    "serve_cache_request",
]
