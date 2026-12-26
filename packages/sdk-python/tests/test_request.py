from __future__ import annotations

import asyncio
import base64
from typing import cast

import pytest
from pydantic import BaseModel

from stagehand import Request
from stagehand._generated.models import RequestDescriptor, RequestIdParams
from stagehand.rpc_client import RPCClient

from ._support import RecordingRPCClient


def descriptor(
    *,
    has_post_data: bool = True,
    content_type: str = "application/x-www-form-urlencoded",
) -> RequestDescriptor:
    return RequestDescriptor(
        request_id="request-1",
        url="https://example.test/final",
        method="POST",
        headers={"content-type": content_type},
        has_post_data=has_post_data,
        resource_type="fetch",
        is_navigation_request=False,
        frame_id="frame-1",
    )


def request_with_body(
    body: bytes | None, *, content_type: str = "application/x-www-form-urlencoded"
) -> tuple[Request, RecordingRPCClient]:
    recording = RecordingRPCClient({
        "request.post_data": {
            "post_data": base64.b64encode(body).decode("ascii") if body is not None else None
        }
    })
    request = Request(
        cast(RPCClient, recording),
        descriptor(has_post_data=body is not None, content_type=content_type),
    )
    return request, recording


def test_request_exposes_metadata_with_defensive_copies() -> None:
    source = descriptor()
    request = Request(cast(RPCClient, RecordingRPCClient()), source)
    source.method = "PUT"

    assert request.url == "https://example.test/final"
    assert request.method == "POST"
    assert request.resource_type == "fetch"
    assert request.is_navigation_request is False
    assert request.frame_id == "frame-1"
    headers = request.headers
    headers["content-type"] = "mutated"
    assert request.headers == {"content-type": "application/x-www-form-urlencoded"}


def test_request_frame_id_can_be_missing() -> None:
    request = Request(
        cast(RPCClient, RecordingRPCClient()),
        descriptor().model_copy(update={"frame_id": None}),
    )
    assert request.frame_id is None


@pytest.mark.asyncio
async def test_request_reads_its_body_lazily_once() -> None:
    request, recording = request_with_body(b"\x00\xff")
    assert recording.calls == []

    first, second = await asyncio.gather(request.post_data_buffer(), request.post_data_buffer())
    assert first == b"\x00\xff"
    assert second == first
    assert [(method, params) for method, params, _ in recording.calls] == [
        ("request.post_data", RequestIdParams(request_id="request-1"))
    ]


@pytest.mark.asyncio
async def test_request_without_a_body_skips_the_rpc() -> None:
    request, recording = request_with_body(None)
    assert await request.post_data_buffer() is None
    assert await request.post_data() is None
    assert await request.post_data_json() is None
    assert recording.calls == []


@pytest.mark.asyncio
async def test_request_post_data_json_parses_forms_and_json() -> None:
    form, _ = request_with_body(b"a=1&b=two+words&empty=")
    assert await form.post_data() == "a=1&b=two+words&empty="
    assert await form.post_data_json() == {"a": "1", "b": "two words", "empty": ""}
    json_body, _ = request_with_body(b"[1, 2]", content_type="application/json")
    assert await json_body.post_data_json() == [1, 2]
    invalid, _ = request_with_body(b"not json", content_type="application/json")
    with pytest.raises(ValueError):
        await invalid.post_data_json()


@pytest.mark.asyncio
async def test_request_decodes_a_leading_utf8_bom_without_changing_the_bytes() -> None:
    text = '{"name":"a\ufeffb"}'
    body = text.encode("utf-8-sig")
    request, _ = request_with_body(body, content_type="application/json")
    assert await request.post_data_json() == {"name": "a\ufeffb"}
    assert await request.post_data() == text
    assert await request.post_data_buffer() == body

    form, _ = request_with_body("a=two+words".encode("utf-8-sig"))
    assert await form.post_data_json() == {"a": "two words"}


@pytest.mark.asyncio
async def test_request_post_data_json_matches_the_media_type_case_insensitively() -> None:
    mixed_case, _ = request_with_body(
        b"a=1", content_type=" Application/X-WWW-Form-Urlencoded ; charset=UTF-8"
    )
    assert await mixed_case.post_data_json() == {"a": "1"}
    lookalike, _ = request_with_body(
        b"a=1", content_type="application/x-www-form-urlencoded-lookalike"
    )
    with pytest.raises(ValueError):
        await lookalike.post_data_json()
    recording = RecordingRPCClient({"request.post_data": {"post_data": "YT0x"}})
    mixed_case_header = Request(
        cast(RPCClient, recording),
        descriptor().model_copy(
            update={"headers": {"Content-Type": "application/x-www-form-urlencoded"}}
        ),
    )
    assert await mixed_case_header.post_data_json() == {"a": "1"}


@pytest.mark.asyncio
async def test_request_rejects_invalid_base64_and_retries_after_failures() -> None:
    recording = RecordingRPCClient({"request.post_data": {"post_data": "not base64!"}})
    request = Request(cast(RPCClient, recording), descriptor())
    with pytest.raises(ValueError, match="invalid base64"):
        await request.post_data_buffer()
    recording.responses["request.post_data"] = {"post_data": "YT0x"}
    assert await request.post_data_buffer() == b"a=1"
    assert len(recording.calls) == 2


@pytest.mark.asyncio
async def test_request_retries_after_a_cancelled_read_fails() -> None:
    release = asyncio.Event()
    calls = 0
    failed_call: asyncio.Task[object] | None = None

    class BlockingClient:
        async def send(
            self, method: str, params: object, result_model: type[BaseModel]
        ) -> BaseModel:
            nonlocal calls, failed_call
            calls += 1
            if calls == 1:
                failed_call = asyncio.current_task()
                await release.wait()
                raise RuntimeError("transport closed")
            return result_model.model_validate({"post_data": "YT0x"})

    request = Request(cast(RPCClient, BlockingClient()), descriptor())
    waiter = asyncio.ensure_future(request.post_data_buffer())
    await asyncio.sleep(0)
    waiter.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiter
    assert failed_call is not None
    release.set()
    # asyncio.wait neither raises nor awaits the call, so it fails with no awaiter.
    await asyncio.wait([failed_call])

    assert await request.post_data_buffer() == b"a=1"
    assert calls == 2
