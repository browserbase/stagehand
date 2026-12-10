from __future__ import annotations

import asyncio
import base64
import json
import math
import sys
from typing import Any, NoReturn

from stagehand_middleware.facade import facade_tools
from stagehand_middleware.facade.tools import sanitize_error_message

from .runtime import BrowserTools, RuntimeConfig, stringify_result

_PROTOCOL_VERSION = "2025-06-18"
_SUPPORTED_PROTOCOL_VERSIONS = frozenset({"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"})

TOOLS: list[dict[str, Any]] = facade_tools()


def _reject_json_constant(token: str) -> NoReturn:
    raise ValueError(f"Invalid JSON constant: {token}")


class StdioServer:
    def __init__(self, config: RuntimeConfig | None = None) -> None:
        self._config = config or RuntimeConfig.from_env()
        self._tools: BrowserTools | None = None
        self._start_lock = asyncio.Lock()

    async def close(self) -> None:
        async with self._start_lock:
            tools = self._tools
            self._tools = None
        if tools is not None:
            await tools.close()

    def _sanitize(self, message: str) -> str:
        secrets = [
            secret
            for secret in (
                self._config.browserbase_api_key,
                self._config.stagehand_model_api_key,
            )
            if isinstance(secret, str) and len(secret) >= 6
        ]
        for secret in sorted(secrets, key=len, reverse=True):
            message = message.replace(secret, "[redacted]")
        return _sanitize_error(message)

    async def handle(self, request: dict[str, Any]) -> dict[str, Any] | None:
        if not isinstance(request, dict):
            return self._rpc_error(None, -32600, "Invalid Request: request must be a JSON object")
        if "id" not in request:
            return None
        request_id = request["id"]
        if request_id is not None and (
            isinstance(request_id, bool)
            or not isinstance(request_id, (str, int, float))
            or (isinstance(request_id, float) and not math.isfinite(request_id))
        ):
            return self._rpc_error(
                None, -32600, "Invalid Request: id must be a string, finite number, or null"
            )
        method = request.get("method")
        if not isinstance(method, str) or not method:
            return self._rpc_error(
                request_id, -32600, "Invalid Request: method must be a non-empty string"
            )
        try:
            if method == "initialize":
                params = request.get("params")
                requested = params.get("protocolVersion") if isinstance(params, dict) else None
                protocol_version = (
                    requested
                    if isinstance(requested, str) and requested in _SUPPORTED_PROTOCOL_VERSIONS
                    else _PROTOCOL_VERSION
                )
                return self._success(
                    request_id,
                    {
                        "protocolVersion": protocol_version,
                        "capabilities": {"tools": {"listChanged": False}},
                        "serverInfo": {"name": "stagehand_browser", "version": "0.1.0"},
                    },
                )
            if method == "ping":
                return self._success(request_id, {})
            if method == "tools/list":
                return self._success(request_id, {"tools": TOOLS})
            if method == "tools/call":
                return self._success(request_id, await self._call_tool(request.get("params")))
            return self._rpc_error(
                request_id, -32601, self._sanitize(f"Method not found: {method}")
            )
        except Exception as error:
            return self._success(
                request_id,
                {
                    "isError": True,
                    "content": [{"type": "text", "text": self._sanitize(str(error))}],
                },
            )

    async def _call_tool(self, params: object) -> dict[str, Any]:
        if not isinstance(params, dict):
            raise TypeError("tools/call params must be an object")
        name = params.get("name")
        if not isinstance(name, str):
            raise ValueError(f"Unknown tool: {name}")
        arguments = params.get("arguments", {})
        if not isinstance(arguments, dict):
            raise TypeError("tool arguments must be an object")

        if name == "run":
            code = arguments.get("code")
            actions = arguments.get("actions")
            if code is not None and not isinstance(code, str):
                raise TypeError("code must be a string")
            if actions is not None and not isinstance(actions, list):
                raise TypeError("actions must be an array")
            if (code is None) == (actions is None):
                raise ValueError("run requires exactly one of code or actions")
            tools = await self._browser_tools()
            result = await tools.run(code=code, actions=actions)
            return {"content": [{"type": "text", "text": stringify_result(result)}]}
        if name == "snapshot":
            include_iframes = arguments.get("includeIframes", True)
            if not isinstance(include_iframes, bool):
                raise TypeError("includeIframes must be a boolean")
            tools = await self._browser_tools()
            tree = await tools.snapshot(include_iframes=include_iframes)
            return {"content": [{"type": "text", "text": tree}]}
        if name == "screenshot":
            full_page = arguments.get("fullPage")
            image_type = arguments.get("type", "png")
            quality = arguments.get("quality")
            if full_page is not None and not isinstance(full_page, bool):
                raise TypeError("fullPage must be a boolean")
            if image_type not in {"png", "jpeg"}:
                raise ValueError("screenshot type must be png or jpeg")
            if quality is not None:
                if isinstance(quality, bool) or not isinstance(quality, (int, float)):
                    raise TypeError("quality must be a number")
                if not math.isfinite(quality) or not 0 <= quality <= 100:
                    raise ValueError("quality must be between 0 and 100")
                if image_type == "png":
                    raise ValueError("quality is only valid for jpeg screenshots")
            tools = await self._browser_tools()
            image, mime_type = await tools.screenshot(
                full_page=full_page,
                type=image_type,
                quality=quality,
            )
            return {
                "content": [
                    {"type": "text", "text": "Screenshot captured."},
                    {
                        "type": "image",
                        "data": base64.b64encode(image).decode("ascii"),
                        "mimeType": mime_type,
                    },
                ]
            }
        raise ValueError(f"Unknown tool: {name}")

    async def _browser_tools(self) -> BrowserTools:
        if self._tools is None:
            async with self._start_lock:
                if self._tools is None:
                    self._tools = await BrowserTools.start(self._config)
        return self._tools

    @staticmethod
    def _success(request_id: object, result: object) -> dict[str, Any]:
        return {"jsonrpc": "2.0", "id": request_id, "result": result}

    @staticmethod
    def _rpc_error(request_id: object, code: int, message: str) -> dict[str, Any]:
        return {
            "jsonrpc": "2.0",
            "id": request_id,
            "error": {"code": code, "message": message},
        }


def _sanitize_error(message: str) -> str:
    return sanitize_error_message(message)


async def serve() -> None:
    server = StdioServer()
    try:
        while line := await asyncio.to_thread(sys.stdin.readline):
            if not line.strip():
                continue
            try:
                parsed = json.loads(line, parse_constant=_reject_json_constant)
            except (json.JSONDecodeError, ValueError, RecursionError) as error:
                response: dict[str, Any] | None = StdioServer._rpc_error(
                    None, -32700, server._sanitize(str(error))
                )
            else:
                if not isinstance(parsed, dict):
                    response = StdioServer._rpc_error(
                        None, -32600, "Invalid Request: request must be a JSON object"
                    )
                else:
                    try:
                        response = await server.handle(parsed)
                    except Exception as error:
                        response = StdioServer._rpc_error(
                            None, -32603, server._sanitize(str(error))
                        )
            if response is not None:
                sys.stdout.write(
                    json.dumps(response, separators=(",", ":"), allow_nan=False) + "\n"
                )
                sys.stdout.flush()
    finally:
        await server.close()


def main() -> None:
    asyncio.run(serve())
