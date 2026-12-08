from __future__ import annotations

import pytest

from stagehand import Request
from stagehand._generated.models import RequestDescriptor


def descriptor(
    post_data: str | None = "a=1&b=two+words&empty=",
    content_type: str = "application/x-www-form-urlencoded",
) -> RequestDescriptor:
    return RequestDescriptor(
        url="https://example.test/final",
        method="POST",
        headers={"content-type": content_type},
        post_data=post_data,
        resource_type="fetch",
        is_navigation_request=False,
        frame_id="frame-1",
    )


def test_request_exposes_metadata_with_defensive_copies() -> None:
    source = descriptor()
    request = Request(source)
    source.method = "PUT"

    assert request.url == "https://example.test/final"
    assert request.method == "POST"
    assert request.post_data == "a=1&b=two+words&empty="
    assert request.resource_type == "fetch"
    assert request.is_navigation_request is False
    assert request.frame_id == "frame-1"
    headers = request.headers
    headers["content-type"] = "mutated"
    assert request.headers == {"content-type": "application/x-www-form-urlencoded"}


def test_request_frame_id_can_be_missing() -> None:
    assert Request(descriptor().model_copy(update={"frame_id": None})).frame_id is None


def test_request_post_data_json_parses_forms_json_and_missing_bodies() -> None:
    assert Request(descriptor()).post_data_json == {"a": "1", "b": "two words", "empty": ""}
    assert Request(descriptor(None)).post_data_json is None
    assert Request(descriptor("[1, 2]", "application/json")).post_data_json == [1, 2]
    with pytest.raises(ValueError):
        _ = Request(descriptor("not json", "application/json")).post_data_json


def test_request_post_data_json_matches_the_media_type_case_insensitively() -> None:
    mixed_case = descriptor("a=1", " Application/X-WWW-Form-Urlencoded ; charset=UTF-8")
    assert Request(mixed_case).post_data_json == {"a": "1"}
    with pytest.raises(ValueError):
        _ = Request(descriptor("a=1", "application/x-www-form-urlencoded-lookalike")).post_data_json
    mixed_case_header = descriptor("a=1").model_copy(
        update={"headers": {"Content-Type": "application/x-www-form-urlencoded"}}
    )
    assert Request(mixed_case_header).post_data_json == {"a": "1"}
