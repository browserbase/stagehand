from __future__ import annotations

import asyncio
import base64
import binascii
import json
from typing import cast
from urllib.parse import parse_qsl

from pydantic import JsonValue

from ._generated.models import RequestDescriptor, RequestIdParams, RequestPostDataResult
from .rpc_client import RPCClient


class Request:
    def __init__(self, rpc_client: RPCClient, descriptor: RequestDescriptor) -> None:
        self._rpc_client = rpc_client
        self._descriptor = descriptor.model_copy(deep=True)
        self._post_data: asyncio.Future[bytes | None] | None = None

    @property
    def url(self) -> str:
        return self._descriptor.url

    @property
    def method(self) -> str:
        return self._descriptor.method

    @property
    def headers(self) -> dict[str, str]:
        return dict(self._descriptor.headers)

    @property
    def resource_type(self) -> str:
        return self._descriptor.resource_type

    @property
    def is_navigation_request(self) -> bool:
        return self._descriptor.is_navigation_request

    @property
    def frame_id(self) -> str | None:
        frame_id = self._descriptor.frame_id
        return frame_id.root if frame_id is not None else None

    async def post_data_buffer(self) -> bytes | None:
        if not self._descriptor.has_post_data:
            return None
        if self._post_data is None:
            self._post_data = asyncio.ensure_future(self._load_post_data())
        try:
            return await asyncio.shield(self._post_data)
        except Exception:
            self._post_data = None
            raise

    async def post_data(self) -> str | None:
        post_data = await self.post_data_buffer()
        return post_data.decode("utf-8") if post_data is not None else None

    async def post_data_json(self) -> JsonValue:
        post_data = await self.post_data()
        if post_data is None:
            return None
        if self._media_type() == "application/x-www-form-urlencoded":
            return dict(parse_qsl(post_data, keep_blank_values=True))
        return cast(JsonValue, json.loads(post_data))

    async def _load_post_data(self) -> bytes | None:
        result = await self._rpc_client.send(
            "request.post_data",
            RequestIdParams(request_id=self._descriptor.request_id),
            RequestPostDataResult,
        )
        if result.post_data is None:
            return None
        try:
            decoded = base64.b64decode(result.post_data, validate=True)
        except (binascii.Error, ValueError) as error:
            raise ValueError("request.post_data returned invalid base64") from error
        if base64.b64encode(decoded).decode("ascii") != result.post_data:
            raise ValueError("request.post_data returned invalid base64")
        return decoded

    def _media_type(self) -> str:
        content_type = next(
            (
                value
                for name, value in self._descriptor.headers.items()
                if name.lower() == "content-type"
            ),
            "",
        )
        return content_type.split(";", 1)[0].strip().lower()
