from __future__ import annotations

import json
from typing import cast
from urllib.parse import parse_qsl

from pydantic import JsonValue

from ._generated.models import RequestDescriptor


class Request:
    def __init__(self, descriptor: RequestDescriptor) -> None:
        self._descriptor = descriptor.model_copy(deep=True)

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
    def post_data(self) -> str | None:
        return self._descriptor.post_data

    @property
    def post_data_json(self) -> JsonValue:
        post_data = self.post_data
        if post_data is None:
            return None
        if self._media_type() == "application/x-www-form-urlencoded":
            return dict(parse_qsl(post_data, keep_blank_values=True))
        return cast(JsonValue, json.loads(post_data))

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
