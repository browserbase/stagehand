import asyncio
import json
from pathlib import Path
from typing import cast

import pytest
from opentelemetry import context as otel_context
from opentelemetry.trace import (
    NonRecordingSpan,
    SpanContext,
    TraceFlags,
    TraceState,
    set_span_in_context,
)
from pydantic import BaseModel, ConfigDict, ValidationError
from typing_extensions import override

from stagehand import rpc_client
from stagehand._generated import models
from stagehand.decision import DecisionCallback, DecisionContext, DecisionRequest, DecisionResult
from stagehand.decision_rpc import register_decision_cancellation, register_decision_handler
from stagehand.file_upload import FilePayload, normalize_file_input
from stagehand.rpc_client import RPCClient, RPCError

JSON = dict[str, object]
CALLBACK_BATCH_WIRE_FIXTURES = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "protocol"
        / "tests"
        / "fixtures"
        / "callback-batch-wire.json"
    ).read_text()
)


class RPCResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ok: bool


class QueueTransport:
    def __init__(self) -> None:
        self.sent: list[JSON] = []
        self.incoming: asyncio.Queue[object] = asyncio.Queue()
        self.outgoing: asyncio.Queue[JSON] = asyncio.Queue()
        self.closed = asyncio.Event()

    async def send(self, message: JSON) -> None:
        self.sent.append(message)
        await self.outgoing.put(message)

    async def receive(self) -> object:
        return await self.incoming.get()

    async def close(self) -> None:
        self.closed.set()


class FailingReceiveTransport(QueueTransport):
    def __init__(self) -> None:
        super().__init__()
        self.fail = asyncio.Event()

    @override
    async def receive(self) -> object:
        await self.fail.wait()
        raise RuntimeError("transport reader failed")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("page_id", "fixture_name"),
    [
        (None, "pageOmitted"),
        ("page-1", "pageProvided"),
    ],
)
async def test_callback_batch_uses_the_normal_pending_request_path(
    page_id: str | None,
    fixture_name: str,
) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    try:
        source = "async () => undefined"
        call = asyncio.create_task(
            client.send(
                "stagehand.callback_batch",
                models.CallbackBatchParams(
                    callback_source=source,
                    options=models.CallbackBatchOptions(
                        **({"page_id": page_id} if page_id is not None else {}),
                        timeout=30_000,
                    ),
                ),
                models.CallbackBatchResult,
            )
        )
        request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)
        assert request == CALLBACK_BATCH_WIRE_FIXTURES[fixture_name]
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": request["id"],
            "result": {},
        })
        result = await call
        assert isinstance(result, models.CallbackBatchResult)
        assert result.value is None
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_callback_batch_preserves_json_numbers_on_the_wire() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    value = {
        "count": 7,
        "ratio": 7.5,
        "large": 9_007_199_254_740_993,
        "nested": [1, 1.5],
    }
    try:
        call = asyncio.create_task(
            client.send(
                "stagehand.callback_batch",
                models.CallbackBatchParams(
                    callback_source="async (_batch, input) => input",
                    input=models.FieldSchema2.model_validate(value),
                    options=models.CallbackBatchOptions(timeout=30_000),
                ),
                models.CallbackBatchResult,
            )
        )
        request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)
        params = cast(dict[str, object], request["params"])
        assert params["input"] == value
        encoded_input = cast(dict[str, object], params["input"])
        assert type(encoded_input["count"]) is int
        assert type(encoded_input["ratio"]) is float
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": request["id"],
            "result": {"value": value},
        })

        result = await call
        assert result.value is not None
        decoded = result.value.model_dump(mode="json")
        assert decoded == value
        assert type(decoded["count"]) is int
        assert type(decoded["ratio"]) is float
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_send_validates_and_serializes_params_and_results() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    call = asyncio.create_task(
        client.send(
            "page.goto",
            models.PageGotoParams(page_id="page-1", url="https://example.com"),
            models.PageNavigationResult,
        )
    )
    request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)

    assert request == {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "page.goto",
        "params": {"page_id": "page-1", "url": "https://example.com"},
    }
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "id": request["id"],
        "result": {
            "page": {"page_id": "page-2", "url": "https://example.com"},
            "response": None,
        },
    })

    try:
        assert await asyncio.wait_for(call, timeout=1) == models.PageNavigationResult(
            page=models.PageRef(page_id="page-2", url="https://example.com"),
            response=None,
        )
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_send_propagates_current_w3c_trace_context() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    parent = NonRecordingSpan(
        SpanContext(
            trace_id=int("4bf92f3577b34da6a3ce929d0e0e4736", 16),
            span_id=int("00f067aa0ba902b7", 16),
            is_remote=False,
            trace_flags=TraceFlags(TraceFlags.SAMPLED),
            trace_state=TraceState.from_header(["vendor=value"]),
        )
    )
    token = otel_context.attach(set_span_in_context(parent))
    try:
        call = asyncio.create_task(
            client.send("context.pages", models.EmptyParams(), models.ContextPagesResult)
        )
        request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)
        assert request["traceparent"] == ("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
        assert request["tracestate"] == "vendor=value"
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": request["id"],
            "result": [],
        })
        assert await asyncio.wait_for(call, timeout=1) == []
    finally:
        otel_context.detach(token)
        await client.close()


@pytest.mark.asyncio
async def test_send_omits_unset_nested_file_metadata() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    call = asyncio.create_task(
        client.send(
            "locator.set_input_files",
            models.LocatorSetInputFilesParams.model_validate({
                "page_id": "page-1",
                "selector": "#upload",
                "files": normalize_file_input(FilePayload(name="hello.txt", buffer=b"hello")),
            }),
            models.LocatorSetInputFilesResult,
        )
    )
    request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)

    assert request["params"] == {
        "page_id": "page-1",
        "selector": "#upload",
        "files": [{"name": "hello.txt", "data": "aGVsbG8="}],
    }
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "id": request["id"],
        "result": {"set": True},
    })

    try:
        assert await asyncio.wait_for(call, timeout=1) == models.LocatorSetInputFilesResult(
            set=True
        )
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_send_strictly_validates_root_model_results() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    call = asyncio.create_task(
        client.send("context.pages", models.EmptyParams(), models.ContextPagesResult)
    )
    request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "id": request["id"],
        "result": [{"page_id": "page-1"}],
    })
    assert await asyncio.wait_for(call, timeout=1) == [models.PageRef(page_id="page-1")]

    invalid_call = asyncio.create_task(
        client.send("context.pages", models.EmptyParams(), models.ContextPagesResult)
    )
    invalid_request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "id": invalid_request["id"],
        "result": [{"page_id": "page-1", "unexpected": True}],
    })
    try:
        with pytest.raises(ValidationError):
            await invalid_call
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_send_revalidates_mutated_params_and_strictly_validates_results() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    params = models.PageSetExtraHTTPHeadersParams(
        page_id="page-1",
        headers={"x-stagehand": "valid"},
    )
    params.headers["x-stagehand"] = 1  # ty: ignore[invalid-assignment]

    try:
        with pytest.raises(ValidationError):
            await client.send("page.set_extra_http_headers", params, models.PageVoidResult)
        assert transport.sent == []

        call = asyncio.create_task(
            client.send(
                "locator.count",
                models.LocatorDescriptor(page_id="page-1", selector="button"),
                models.LocatorCountResult,
            )
        )
        request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": request["id"],
            "result": "1",
        })
        with pytest.raises(ValidationError):
            await call
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_on_request_uses_explicit_models_and_returns_validated_results() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)

    async def handle_request(params: models.EmptyParams) -> RPCResult:
        assert params == models.EmptyParams()
        return RPCResult(ok=True)

    remove_first = client.on_request(
        "test.request",
        models.EmptyParams,
        RPCResult,
        handle_request,
    )
    remove_current = client.on_request(
        "test.request",
        models.EmptyParams,
        RPCResult,
        handle_request,
    )
    remove_first()
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "id": 7,
        "method": "test.request",
        "params": {},
    })
    assert await asyncio.wait_for(transport.outgoing.get(), timeout=1) == {
        "jsonrpc": "2.0",
        "id": 7,
        "result": {"ok": True},
    }

    remove_current()
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "id": 8,
        "method": "test.request",
        "params": {},
    })
    try:
        assert await asyncio.wait_for(transport.outgoing.get(), timeout=1) == {
            "jsonrpc": "2.0",
            "id": 8,
            "error": {"code": -32601, "message": "Method not found"},
        }
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_on_request_validates_root_model_params_and_results() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)

    def generate(params: models.LLMGenerateParams) -> models.LLMGenerateResult:
        assert isinstance(params.root, models.LLMStructuredGenerateParams)
        return models.LLMGenerateResult(
            root=models.LLMStructuredGenerateResult.model_validate({
                "role": models.LLMRole.assistant,
                "content": models.LLMTextContent(type="text", text='{"answer":true}'),
                "output_format": "json_schema",
                "structured_content": {"answer": True},
            })
        )

    client.on_request(
        "llm.generate",
        models.LLMGenerateParams,
        models.LLMGenerateResult,
        generate,
    )
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "id": 9,
        "method": "llm.generate",
        "params": {
            "messages": [{"role": "user", "content": {"type": "text", "text": "Answer"}}],
            "response_format": {
                "type": "json_schema",
                "name": "answer",
                "schema": {"type": "object"},
            },
        },
    })
    assert await asyncio.wait_for(transport.outgoing.get(), timeout=1) == {
        "jsonrpc": "2.0",
        "id": 9,
        "result": {
            "role": "assistant",
            "content": {"type": "text", "text": '{"answer":true}'},
            "output_format": "json_schema",
            "structured_content": {"answer": True},
        },
    }

    def invalid_result(_params: models.LLMGenerateParams) -> models.LLMGenerateResult:
        return cast(models.LLMGenerateResult, {"unexpected": True})

    client.on_request(
        "llm.generate",
        models.LLMGenerateParams,
        models.LLMGenerateResult,
        invalid_result,
    )
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "id": 10,
        "method": "llm.generate",
        "params": {
            "messages": [{"role": "user", "content": {"type": "text", "text": "Answer"}}],
            "response_format": {
                "type": "json_schema",
                "name": "answer",
                "schema": {"type": "object"},
            },
        },
    })
    try:
        assert await asyncio.wait_for(transport.outgoing.get(), timeout=1) == {
            "jsonrpc": "2.0",
            "id": 10,
            "error": {"code": -32603, "message": "Internal error"},
        }
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_on_request_rejects_invalid_params_and_reports_handler_errors() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)

    def fail(_params: models.EmptyParams) -> RPCResult:
        raise LookupError("model callback failed")

    client.on_request("test.request", models.EmptyParams, RPCResult, fail)
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "id": 9,
        "method": "test.request",
        "params": {"unexpected": True},
    })
    assert await asyncio.wait_for(transport.outgoing.get(), timeout=1) == {
        "jsonrpc": "2.0",
        "id": 9,
        "error": {"code": -32602, "message": "Invalid params"},
    }

    await transport.incoming.put({
        "jsonrpc": "2.0",
        "id": 10,
        "method": "test.request",
        "params": {},
    })
    try:
        assert await asyncio.wait_for(transport.outgoing.get(), timeout=1) == {
            "jsonrpc": "2.0",
            "id": 10,
            "error": {
                "code": -32603,
                "message": "model callback failed",
                "data": {"name": "LookupError"},
            },
        }
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_on_notification_validates_and_flushes_buffered_messages() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    received: list[str] = []
    handled = asyncio.Event()

    await transport.incoming.put({
        "jsonrpc": "2.0",
        "method": "stagehand.log",
        "params": {"level": "info", "message": "Browser started", "data": {}},
    })
    await asyncio.sleep(0)

    async def listener(params: models.StagehandLog) -> None:
        received.append(params.message)
        handled.set()

    remove = client.on_notification("stagehand.log", models.StagehandLog, listener)
    await asyncio.wait_for(handled.wait(), timeout=1)
    assert received == ["Browser started"]

    remove()
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "method": "stagehand.log",
        "params": {"level": "info", "message": "Not delivered", "data": {}},
    })
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    try:
        assert received == ["Browser started"]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_receive_sends_standard_parse_and_invalid_request_errors() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    await transport.incoming.put("{")
    assert await asyncio.wait_for(transport.outgoing.get(), timeout=1) == {
        "jsonrpc": "2.0",
        "id": None,
        "error": {"code": -32700, "message": "Parse error"},
    }

    await transport.incoming.put({"jsonrpc": "2.0", "id": 4, "method": 1, "params": {}})
    try:
        assert await asyncio.wait_for(transport.outgoing.get(), timeout=1) == {
            "jsonrpc": "2.0",
            "id": 4,
            "error": {"code": -32600, "message": "Invalid request"},
        }
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_error_responses_preserve_the_json_rpc_code_and_data() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    call = asyncio.create_task(client.send("test.request", models.EmptyParams(), RPCResult))
    request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "id": request["id"],
        "error": {
            "code": -32603,
            "message": "Runtime failed",
            "data": {"name": "RuntimeError"},
        },
    })

    try:
        with pytest.raises(RPCError, match="Runtime failed") as raised:
            await call
        assert raised.value.code == -32603
        assert raised.value.data == {"name": "RuntimeError"}
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_response_timeout_and_transport_close_reject_pending_requests(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(rpc_client, "_RPC_RESPONSE_GRACE_MS", 50)
    timeout_transport = QueueTransport()
    timeout_client = RPCClient(timeout_transport)
    try:
        with pytest.raises(
            TimeoutError, match=r"RPC response timed out after 0\.05s: test\.request"
        ) as raised:
            await timeout_client.send("test.request", models.EmptyParams(), RPCResult)
        assert isinstance(raised.value.__cause__, TimeoutError)
        assert not timeout_client._pending
    finally:
        await timeout_client.close()

    failing_transport = FailingReceiveTransport()
    failing_client = RPCClient(failing_transport)
    call = asyncio.create_task(failing_client.send("test.request", models.EmptyParams(), RPCResult))
    await asyncio.wait_for(failing_transport.outgoing.get(), timeout=1)
    failing_transport.fail.set()
    with pytest.raises(RuntimeError, match="transport reader failed"):
        await call
    await asyncio.wait_for(failing_transport.closed.wait(), timeout=1)


@pytest.mark.asyncio
async def test_pdf_timeout_reports_the_operation_deadline_plus_grace(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(rpc_client, "_RPC_RESPONSE_GRACE_MS", 50)
    client = RPCClient(QueueTransport())
    try:
        with pytest.raises(
            TimeoutError, match=r"RPC response timed out after 0\.055s: page\.pdf"
        ) as raised:
            await client.send(
                "page.pdf",
                models.PagePDFParams(page_id="page-1", options=models.PagePDFOptions(timeout=5)),
                models.PagePDFResult,
            )
        assert isinstance(raised.value.__cause__, TimeoutError)
        assert not client._pending
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_pdf_caller_cancellation_is_not_converted_to_a_response_timeout() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    call = asyncio.create_task(
        client.send("page.pdf", models.PagePDFParams(page_id="page-1"), models.PagePDFResult)
    )
    try:
        await asyncio.wait_for(transport.outgoing.get(), timeout=1)
        call.cancel("caller canceled")
        with pytest.raises(asyncio.CancelledError, match="caller canceled"):
            await call
        assert not client._pending
    finally:
        await client.close()


def test_response_deadline_uses_operation_parameters_and_skips_stagehand_init() -> None:
    act_params = models.StagehandActParams.model_validate({
        "page_id": "page-1",
        "instruction": "Click",
        "options": {"timeout": 30_000},
    })
    observe_params = models.StagehandObserveParams.model_validate({
        "page_id": "page-1",
        "options": {"timeout": 20_000},
    })
    extract_params = models.StagehandExtractParams.model_validate({
        "page_id": "page-1",
        "instruction": "Extract",
        "schema": {"type": "object"},
        "options": {"timeout": 15_000},
    })

    assert rpc_client._rpc_response_timeout_seconds("stagehand.act", act_params) == 40
    assert rpc_client._rpc_response_timeout_seconds("stagehand.observe", observe_params) == 30
    assert rpc_client._rpc_response_timeout_seconds("stagehand.extract", extract_params) == 25
    assert rpc_client._rpc_response_timeout_seconds("stagehand.init", models.EmptyParams()) is None


def test_response_deadline_uses_operation_defaults() -> None:
    params = models.EmptyParams()
    expected = {
        "page.goto": 25,
        "page.reload": 25,
        "page.go_back": 25,
        "page.go_forward": 25,
        "page.wait_for_load_state": 25,
        "page.wait_for_selector": 40,
        "page.pdf": 40,
        "page.snapshot": 30,
        "page.webmcp_tools": 11,
    }

    for method, timeout in expected.items():
        assert rpc_client._rpc_response_timeout_seconds(method, params) == timeout


@pytest.mark.parametrize("method", ["page.pdf", "page.snapshot", "page.screenshot"])
@pytest.mark.parametrize("timeout,expected", [(250, 10.25), (45_000, 55), (0, None)])
def test_capture_response_deadline_honors_explicit_timeout(
    method: str, timeout: float, expected: float | None
) -> None:
    if method == "page.pdf":
        params: models.PagePDFParams | models.PageSnapshotParams | models.PageScreenshotParams = (
            models.PagePDFParams(page_id="page-1", options=models.PagePDFOptions(timeout=timeout))
        )
    elif method == "page.snapshot":
        params = models.PageSnapshotParams(
            page_id="page-1", options=models.PageSnapshotOptions(timeout=timeout)
        )
    else:
        params = models.PageScreenshotParams(
            page_id="page-1", options=models.PageScreenshotOptions(timeout=timeout)
        )
    assert rpc_client._rpc_response_timeout_seconds(method, params) == expected


@pytest.mark.parametrize("timeout,expected", [(250, 10.25), (45_000, 55), (0, None)])
def test_selector_response_deadline_honors_explicit_timeout(
    timeout: int, expected: float | None
) -> None:
    params = models.PageWaitForSelectorParams(
        page_id="page-1",
        selector="button",
        options=models.PageWaitForSelectorOptions(timeout=timeout),
    )
    assert rpc_client._rpc_response_timeout_seconds("page.wait_for_selector", params) == expected


def test_response_deadline_preserves_v3_unbounded_operations() -> None:
    params = models.EmptyParams()
    methods = {
        "stagehand.init",
        "stagehand.close",
        "stagehand.act",
        "stagehand.extract",
        "stagehand.observe",
        "context.new_page",
        "context.add_init_script",
        "context.set_extra_http_headers",
        "context.get_domain_policy",
        "context.set_domain_policy",
        "context.cookies",
        "context.add_cookies",
        "context.clear_cookies",
        "context.clipboard_read_text",
        "context.clipboard_write_text",
        "context.clipboard_clear",
        "context.clipboard_paste",
        "context.clipboard_copy",
        "context.clipboard_cut",
        "page.close",
        "page.evaluate",
        "page.screenshot",
        "page.webmcp_invocation_result",
    }

    for method in methods:
        assert rpc_client._rpc_response_timeout_seconds(method, params) is None


@pytest.mark.asyncio
async def test_invalid_response_closes_client_and_rejects_pending_request() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    call = asyncio.create_task(client.send("test.request", models.EmptyParams(), RPCResult))
    request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "id": request["id"],
        "result": {"ok": True},
        "unexpected": True,
    })

    with pytest.raises(RuntimeError, match="Invalid JSON-RPC response"):
        await call
    await asyncio.wait_for(transport.closed.wait(), timeout=1)


@pytest.mark.asyncio
@pytest.mark.parametrize("close_transport", [True, False])
async def test_close_waits_for_all_listeners_before_propagating_failure(
    close_transport: bool,
) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    started = asyncio.Event()
    failed = asyncio.Event()
    release = asyncio.Event()
    finished = asyncio.Event()
    failure = RuntimeError("cleanup failed")

    async def failing_listener() -> None:
        await started.wait()
        failed.set()
        raise failure

    async def delayed_listener() -> None:
        started.set()
        await release.wait()
        assert not transport.closed.is_set()
        finished.set()

    client.on_close(failing_listener)
    client.on_close(delayed_listener)
    closing = asyncio.create_task(client.close(close_transport=close_transport))
    try:
        await asyncio.wait_for(failed.wait(), timeout=1)
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert not closing.done()
        assert not transport.closed.is_set()
        release.set()
        with pytest.raises(RuntimeError, match="cleanup failed") as error:
            await asyncio.wait_for(closing, timeout=1)
        assert error.value is failure
        assert finished.is_set()
        assert transport.closed.is_set() is close_transport
    finally:
        release.set()
        await asyncio.gather(closing, return_exceptions=True)


@pytest.mark.asyncio
async def test_close_can_detach_without_closing_transport() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    call = asyncio.create_task(client.send("test.request", models.EmptyParams(), RPCResult))
    await asyncio.wait_for(transport.outgoing.get(), timeout=1)

    async def handle(_params: models.EmptyParams) -> RPCResult:
        return RPCResult(ok=True)

    async def notify(_params: models.EmptyParams) -> None:
        return None

    client.on_request("test.handler", models.EmptyParams, RPCResult, handle)
    client.on_notification("test.notification", models.EmptyParams, notify)
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "method": "test.buffered",
        "params": {},
    })

    async def wait_for_buffered_notification() -> None:
        while not client._pending_notifications:
            await asyncio.sleep(0)

    await asyncio.wait_for(wait_for_buffered_notification(), timeout=1)
    assert client._pending_notifications

    reason = RuntimeError("detached")
    await client.close(reason, close_transport=False)

    assert transport.closed.is_set() is False
    with pytest.raises(RuntimeError, match="detached"):
        await call
    assert client._pending == {}
    assert client._request_handlers == {}
    assert client._notification_listeners == {}
    assert client._pending_notifications == []
    with pytest.raises(RuntimeError, match="RPC client is closed"):
        await client.send("test.request", models.EmptyParams(), RPCResult)

    with pytest.raises(RuntimeError, match="RPC client is closed"):
        await client.send(
            "stagehand.callback_batch",
            models.CallbackBatchParams(
                callback_source="async ({ page }) => page.title()",
                input=models.FieldSchema2.model_validate(None),
                options=models.CallbackBatchOptions(timeout=30_000),
            ),
            models.CallbackBatchResult,
        )


@pytest.mark.parametrize(
    "method",
    [
        method
        for method in json.loads(
            (Path(__file__).resolve().parents[2] / "protocol" / "stagehand.v4.json").read_text()
        )["properties"]["methods"]["properties"]
        if method.startswith("locator.")
    ],
)
@pytest.mark.parametrize(
    ("options", "expected"),
    [
        (None, 30),
        ({}, 30),
        ({"timeout": 0}, None),
        ({"timeout": 5000}, 15),
    ],
)
def test_locator_response_deadlines(
    method: str, options: dict[str, float] | None, expected: float | None
) -> None:
    params = models.LocatorParams.model_validate({
        "page_id": "page-1",
        "selector": "button",
        **({"options": options} if options is not None else {}),
    })
    assert rpc_client._rpc_response_timeout_seconds(method, params) == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("timeout", [None, 20, 0])
async def test_locator_response_wait_uses_default_override_and_zero(
    monkeypatch: pytest.MonkeyPatch,
    timeout: float | None,
) -> None:
    monkeypatch.setattr(rpc_client, "_RPC_RESPONSE_GRACE_MS", 10)
    monkeypatch.setattr(rpc_client, "_DEFAULT_LOCATOR_TIMEOUT_MS", 20)
    transport = QueueTransport()
    client = RPCClient(transport)
    params = models.LocatorParams.model_validate({
        "page_id": "page-1",
        "selector": "button",
        **({"options": {"timeout": timeout}} if timeout is not None else {}),
    })
    call = asyncio.create_task(client.send("locator.count", params, models.LocatorCountResult))
    try:
        request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)
        if timeout == 0:
            await asyncio.sleep(0.06)
            assert not call.done()
            await transport.incoming.put({"jsonrpc": "2.0", "id": request["id"], "result": 2})
            assert await asyncio.wait_for(call, timeout=1) == 2
        else:
            with pytest.raises(
                TimeoutError, match=r"RPC response timed out after 0\.03s: locator\.count"
            ):
                await asyncio.wait_for(call, timeout=1)
        assert client._pending == {}
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_screenshot_response_wait_honors_zero_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(rpc_client, "_RPC_RESPONSE_GRACE_MS", 10)
    transport = QueueTransport()
    client = RPCClient(transport)
    params = models.PageScreenshotParams.model_validate({
        "page_id": "page-1",
        "options": {"timeout": 0},
    })
    call = asyncio.create_task(client.send("page.screenshot", params, models.PageScreenshotResult))
    try:
        request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)
        await asyncio.sleep(0.06)
        assert not call.done()
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": request["id"],
            "result": {"data": "AQ=="},
        })
        assert (await asyncio.wait_for(call, timeout=1)).data == "AQ=="
        assert client._pending == {}
    finally:
        await client.close()
        await asyncio.gather(call, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("timeout", [None, 20, 0])
async def test_selector_response_wait_uses_default_override_and_zero(
    monkeypatch: pytest.MonkeyPatch,
    timeout: int | None,
) -> None:
    monkeypatch.setattr(rpc_client, "_RPC_RESPONSE_GRACE_MS", 10)
    monkeypatch.setitem(rpc_client._DEFAULT_OPERATION_TIMEOUT_MS, "page.wait_for_selector", 20)
    transport = QueueTransport()
    client = RPCClient(transport)
    params = models.PageWaitForSelectorParams.model_validate({
        "page_id": "page-1",
        "selector": "button",
        **({"options": {"timeout": timeout}} if timeout is not None else {}),
    })
    call = asyncio.create_task(
        client.send("page.wait_for_selector", params, models.PageWaitForSelectorResult)
    )
    try:
        request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)
        if timeout == 0:
            await asyncio.sleep(0.06)
            assert not call.done()
            await transport.incoming.put({
                "jsonrpc": "2.0",
                "id": request["id"],
                "result": {"matched": True},
            })
            assert (await asyncio.wait_for(call, timeout=1)).matched is True
        else:
            with pytest.raises(
                TimeoutError, match=r"RPC response timed out after 0\.03s: page\.wait_for_selector"
            ):
                await asyncio.wait_for(call, timeout=1)
        assert client._pending == {}
    finally:
        await client.close()
        await asyncio.gather(call, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("timeout", [None, 0, 5000])
async def test_canceling_a_locator_task_stops_the_client_wait(timeout: float | None) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    params = models.LocatorParams.model_validate({
        "page_id": "page-1",
        "selector": "button",
        **({"options": {"timeout": timeout}} if timeout is not None else {}),
    })
    call = asyncio.create_task(client.send("locator.count", params, models.LocatorCountResult))
    try:
        request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)
        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await call
        assert client._pending == {}
        await client._receive({"jsonrpc": "2.0", "id": request["id"], "result": 2})
        assert transport.sent == [request]
        assert not client._closed
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_locator_timeout_error_keeps_remote_message_and_details() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    call = asyncio.create_task(
        client.send(
            "locator.count",
            models.LocatorParams.model_validate({"page_id": "page-1", "selector": "button"}),
            models.LocatorCountResult,
        )
    )
    try:
        request = await asyncio.wait_for(transport.outgoing.get(), timeout=1)
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": request["id"],
            "error": {
                "code": -32603,
                "message": "locator.count timed out after 20000ms while resolving frame",
                "data": {"name": "TimeoutError"},
            },
        })
        with pytest.raises(
            RPCError, match="locator.count timed out after 20000ms while resolving frame"
        ) as raised:
            await call
        assert raised.value.data == {"name": "TimeoutError"}
        assert raised.value.code == -32603
        assert client._pending == {}
    finally:
        await client.close()


@pytest.mark.parametrize("choice_style", ["described", "ID-only", "mixed"])
@pytest.mark.parametrize("answered_id", ["Billing_Save-1", "Profile_Save-2", "injected"])
async def test_decision_registration_validates_original_choices_and_unregisters(
    answered_id: str,
    choice_style: str,
) -> None:
    fixture = json.loads(
        (Path(__file__).parents[2] / "protocol/tests/fixtures/decision-wire.json").read_text()
    )
    params = fixture["params"]
    fixture["params"] = {
        "state": params["state"],
        "questions": {
            "target": {
                **params["questions"]["Target_ID-1"],
                "criteria": next(
                    case["criteria"]
                    for case in fixture["criteriaSets"]
                    if case["name"] == choice_style
                ),
            }
        },
        "remaining_timeout_ms": params["remaining_timeout_ms"],
    }
    transport = QueueTransport()
    client = RPCClient(transport)
    cancellations: list[models.DecisionCancelParams] = []
    cancelled = asyncio.Event()

    def cancel(params: models.DecisionCancelParams) -> None:
        cancellations.append(params)
        cancelled.set()

    async def decide(params: DecisionRequest, context: DecisionContext) -> DecisionResult:
        assert context.request_id == 42
        assert params.state[0].text == fixture["params"]["state"][0]["text"]
        question = params.questions["target"]
        assert isinstance(question, models.DecisionChoiceQuestion)
        assert question.instructions == fixture["params"]["questions"]["target"]["instructions"]
        assert question.criteria == fixture["params"]["questions"]["target"]["criteria"]
        assert 0 < context.remaining_ms() <= fixture["params"]["remaining_timeout_ms"]
        question.criteria["injected"] = None
        return DecisionResult.model_validate({
            "answers": {"target": {"type": "choice", "choice": answered_id}},
            "diagnostics": {"providerRequestID": "preserved"},
        })

    remove_handler = register_decision_handler(client, decide)
    remove_cancellation = register_decision_cancellation(client, cancel)
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 42,
            "method": "decision.request",
            "params": fixture["params"],
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        if answered_id == "injected":
            assert "error" in response
        else:
            assert response == {
                "jsonrpc": "2.0",
                "id": 42,
                "result": {
                    "answers": {"target": {"type": "choice", "choice": answered_id}},
                    "diagnostics": {"providerRequestID": "preserved"},
                },
            }
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "method": "decision.cancel",
            "params": {"request_id": 42, "reason": "timeout"},
        })
        await asyncio.wait_for(cancelled.wait(), 1)
        assert cancellations[0].model_dump(mode="json") == {"request_id": 42, "reason": "timeout"}
        assert transport.outgoing.empty()
        remove_handler()
        remove_cancellation()
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "method": "decision.cancel",
            "params": {"request_id": 42, "reason": "cancelled"},
        })
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 43,
            "method": "decision.request",
            "params": fixture["params"],
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        assert cast(dict[str, object], response["error"])["code"] == -32601
        assert len(cancellations) == 1
    finally:
        await client.close()


@pytest.mark.parametrize("stop", ["cancelled", "timeout", "deadline", "remove", "disconnect"])
@pytest.mark.parametrize("late_failure", [False, True])
async def test_decision_stops_without_waiting_for_uncooperative_provider(
    stop: str,
    late_failure: bool,
) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    started = asyncio.Event()
    cancelled = asyncio.Event()
    finish = asyncio.Event()
    tasks: list[asyncio.Task[object]] = []

    async def decide(_: DecisionRequest, context: DecisionContext) -> DecisionResult:
        task = asyncio.current_task()
        assert task is not None
        tasks.append(task)
        assert context.request_id == 0
        started.set()
        try:
            await finish.wait()
        except asyncio.CancelledError:
            cancelled.set()
            await finish.wait()
        if late_failure:
            raise RuntimeError("late provider failure")
        return DecisionResult.model_validate({
            "answers": {"target": {"type": "choice", "choice": "none"}}
        })

    remove = register_decision_handler(client, decide)
    params: JSON = {
        "state": [{"type": "text", "text": "Save"}],
        "questions": {
            "target": {
                "type": "choice",
                "instructions": "Choose one",
                "criteria": {"none": "None of these"},
            }
        },
    }
    if stop == "deadline":
        params["remaining_timeout_ms"] = 20
    await transport.incoming.put({
        "jsonrpc": "2.0",
        "id": 0,
        "method": "decision.request",
        "params": params,
    })
    try:
        await asyncio.wait_for(started.wait(), 1)
        if stop in {"cancelled", "timeout"}:
            await transport.incoming.put({
                "jsonrpc": "2.0",
                "method": "decision.cancel",
                "params": {"request_id": 0, "reason": stop},
            })
        elif stop == "remove":
            remove()
        elif stop == "disconnect":
            await asyncio.wait_for(client.close(), 1)
        await asyncio.wait_for(cancelled.wait(), 1)
        if stop == "disconnect":
            assert transport.outgoing.empty()
        else:
            response = await asyncio.wait_for(transport.outgoing.get(), 1)
            assert response["id"] == 0
            error = cast(JSON, response["error"])
            assert error["data"] == {
                "name": "TimeoutError" if stop in {"timeout", "deadline"} else "RuntimeError"
            }
        finish.set()
        await asyncio.gather(*tasks, return_exceptions=True)
        assert transport.outgoing.empty()
    finally:
        finish.set()
        remove()
        await client.close()
        await asyncio.gather(*tasks, return_exceptions=True)
    assert client._request_handlers == {}
    assert client._notification_listeners == {}
    assert client._close_listeners == {}


async def test_decision_cancellation_is_isolated_and_completed_ids_are_ignored() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    started = [asyncio.Event(), asyncio.Event()]
    cancelled = [asyncio.Event(), asyncio.Event()]
    finish = [asyncio.Event(), asyncio.Event()]

    async def decide(_: DecisionRequest, context: DecisionContext) -> DecisionResult:
        index = context.request_id
        assert context.remaining_ms() == float("inf")
        started[index].set()
        try:
            await finish[index].wait()
            return DecisionResult.model_validate({"answers": {"target": {"type": "refusal"}}})
        except asyncio.CancelledError:
            cancelled[index].set()
            raise

    remove = register_decision_handler(client, decide)
    for request_id in range(2):
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "decision.request",
            "params": {
                "state": [{"type": "text", "text": "Save"}],
                "questions": {
                    "target": {
                        "type": "choice",
                        "instructions": "Choose one",
                        "criteria": {"save": "Save"},
                    }
                },
            },
        })
    try:
        await asyncio.wait_for(asyncio.gather(*(event.wait() for event in started)), 1)
        for request_id in [999, 0]:
            await transport.incoming.put({
                "jsonrpc": "2.0",
                "method": "decision.cancel",
                "params": {"request_id": request_id, "reason": "cancelled"},
            })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        assert response["id"] == 0 and "error" in response
        assert not cancelled[1].is_set()
        finish[1].set()
        assert await asyncio.wait_for(transport.outgoing.get(), 1) == {
            "jsonrpc": "2.0",
            "id": 1,
            "result": {"answers": {"target": {"type": "refusal"}}},
        }
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "method": "decision.cancel",
            "params": {"request_id": 1, "reason": "timeout"},
        })
        # A following request confirms the cancellation notification has been processed.
        await transport.incoming.put({"jsonrpc": "2.0", "id": 9, "method": "unknown", "params": {}})
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        assert response["id"] == 9
        assert not cancelled[1].is_set()
        assert transport.outgoing.empty()
    finally:
        remove()
        await client.close()


@pytest.mark.parametrize("timeout", [0, None])
async def test_decision_expiry_and_provider_self_cancellation_return_errors(
    timeout: int | None,
) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    called = False

    async def decide(_: DecisionRequest, __: DecisionContext) -> DecisionResult:
        nonlocal called
        called = True
        raise asyncio.CancelledError()

    remove = register_decision_handler(client, decide)
    params: JSON = {
        "state": [{"type": "text", "text": "Save"}],
        "questions": {
            "target": {"type": "choice", "instructions": "Choose one", "criteria": {"save": "Save"}}
        },
    }
    if timeout is not None:
        params["remaining_timeout_ms"] = timeout
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 0,
            "method": "decision.request",
            "params": params,
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        error = cast(JSON, response["error"])
        assert error["data"] == {"name": "TimeoutError" if timeout == 0 else "RuntimeError"}
        if timeout == 0:
            assert error["message"] == "Decision timed out after its 0ms budget"
        assert called is (timeout is None)
    finally:
        remove()
        await client.close()


async def test_request_context_exposes_incoming_id() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)

    def handle(params: models.EmptyParams, context: rpc_client.RPCRequestContext) -> RPCResult:
        assert params == models.EmptyParams()
        assert context.request_id == 91
        return RPCResult(ok=True)

    client.on_request_with_context("test.context", models.EmptyParams, RPCResult, handle)
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 91,
            "method": "test.context",
            "params": {},
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        assert response == {"jsonrpc": "2.0", "id": 91, "result": {"ok": True}}
    finally:
        await client.close()


@pytest.mark.parametrize("fail", [False, True])
async def test_close_suppresses_late_handler_result_or_error(fail: bool) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    started = asyncio.Event()

    async def handle(_params: models.EmptyParams) -> RPCResult:
        started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            if fail:
                raise RuntimeError("late handler error") from None
            return RPCResult(ok=True)
        raise AssertionError("Handler must be cancelled")

    client.on_request("test.late", models.EmptyParams, RPCResult, handle)
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "test.late",
            "params": {},
        })
        await asyncio.wait_for(started.wait(), 1)
    finally:
        await client.close()
    assert not transport.sent


GENERIC_DECISION_FIXTURE = json.loads(
    (Path(__file__).parents[2] / "protocol/tests/fixtures/decision-wire.json").read_text()
)


@pytest.mark.parametrize("wire_result", GENERIC_DECISION_FIXTURE["results"])
@pytest.mark.parametrize("asynchronous", [False, True])
async def test_generic_decision_round_trips_mixed_questions_and_answers(
    wire_result: JSON, asynchronous: bool
) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)

    def decide(request: DecisionRequest, context: DecisionContext) -> DecisionResult:
        assert context.request_id == 42
        assert not hasattr(request, "remaining_timeout_ms")
        assert isinstance(request.state[0], models.DecisionTextStatePart)
        assert request.state[0].type == "text"
        assert isinstance(request.questions["Target_ID-1"], models.DecisionChoiceQuestion)
        assert isinstance(request.questions["Match_Exists-2"], models.DecisionBooleanQuestion)
        assert request.questions["Target_ID-1"].criteria["Billing_Save-1"] is None
        assert request.questions["Match_Exists-2"].type == "boolean"
        assert [part.model_dump(mode="json") for part in request.state] == GENERIC_DECISION_FIXTURE[
            "params"
        ]["state"]
        assert {
            id: question.model_dump(mode="json", exclude_unset=True)
            for id, question in request.questions.items()
        } == GENERIC_DECISION_FIXTURE["params"]["questions"]
        assert request.metadata is not None
        assert request.metadata.model_dump(mode="json") == {
            "source": "getByPrompt",
            "operation": "click",
        }
        # Answers are matched by ID, regardless of their order.
        return DecisionResult.model_validate({
            **wire_result,
            "answers": dict(reversed(cast(JSON, wire_result["answers"]).items())),
        })

    async def async_decide(request: DecisionRequest, context: DecisionContext) -> DecisionResult:
        await asyncio.sleep(0)
        return decide(request, context)

    remove = register_decision_handler(client, async_decide if asynchronous else decide)
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 42,
            "method": "decision.request",
            "params": GENERIC_DECISION_FIXTURE["params"],
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        assert response == {
            "jsonrpc": "2.0",
            "id": 42,
            "result": {
                **wire_result,
                "answers": dict(reversed(cast(JSON, wire_result["answers"]).items())),
            },
        }
        assert "decision.choose" not in client._request_handlers
    finally:
        remove()
        await client.close()


@pytest.mark.parametrize(
    "answers, message",
    [
        ({"Target_ID-1": {"type": "refusal"}}, "exactly one answer"),
        (
            {"Target_ID-1": {"type": "refusal"}, "unknown": {"type": "refusal"}},
            "supplied questions",
        ),
        (
            {
                "Target_ID-1": {"type": "boolean", "probability": 0.5},
                "Match_Exists-2": {"type": "refusal"},
            },
            "Answer type",
        ),
        (
            {
                "Target_ID-1": {"type": "refusal"},
                "Match_Exists-2": {"type": "choice", "choice": "Billing_Save-1"},
            },
            "Answer type",
        ),
        (
            {
                "Target_ID-1": {"type": "choice", "choice": "unknown"},
                "Match_Exists-2": {"type": "refusal"},
            },
            "Answered choice",
        ),
        (
            {
                "Target_ID-1": {
                    "type": "choice",
                    "choice": "Billing_Save-1",
                    "probabilities": {"unknown": 0.5},
                },
                "Match_Exists-2": {"type": "refusal"},
            },
            "Probability ID",
        ),
        (
            {
                "Target_ID-1": {"type": "refusal"},
                "Match_Exists-2": {"type": "refusal"},
                "extra": {"type": "refusal"},
            },
            "supplied questions",
        ),
    ],
)
async def test_generic_decision_validates_answers_against_each_original_question(
    answers: JSON, message: str
) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    remove = register_decision_handler(
        client, lambda *_: DecisionResult.model_validate({"answers": answers})
    )
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "decision.request",
            "params": GENERIC_DECISION_FIXTURE["params"],
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        assert message in cast(str, cast(JSON, response["error"])["message"])
    finally:
        remove()
        await client.close()


async def test_decision_deadline_is_readable_from_a_worker_thread() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    remaining: list[float] = []

    async def decide(request: DecisionRequest, context: DecisionContext) -> DecisionResult:
        remaining.append(await asyncio.to_thread(context.remaining_ms))
        return DecisionResult.model_validate(GENERIC_DECISION_FIXTURE["results"][0])

    remove = register_decision_handler(client, decide)
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "decision.request",
            "params": GENERIC_DECISION_FIXTURE["params"],
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        assert "result" in response
        assert 0 < remaining[0] <= GENERIC_DECISION_FIXTURE["params"]["remaining_timeout_ms"]
    finally:
        remove()
        await client.close()


@pytest.mark.parametrize("asynchronous", [False, True])
async def test_failing_decision_cancellation_listener_keeps_the_connection_open(
    asynchronous: bool, caplog: pytest.LogCaptureFixture
) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    called = asyncio.Event()

    def cancel(params: models.DecisionCancelParams) -> None:
        called.set()
        raise RuntimeError("listener failed")

    async def async_cancel(params: models.DecisionCancelParams) -> None:
        cancel(params)

    remove_cancellation = register_decision_cancellation(
        client, async_cancel if asynchronous else cancel
    )
    remove = register_decision_handler(
        client, lambda *_: DecisionResult.model_validate(GENERIC_DECISION_FIXTURE["results"][0])
    )
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "method": "decision.cancel",
            "params": {"request_id": 7, "reason": "cancelled"},
        })
        await asyncio.wait_for(called.wait(), 1)
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "decision.request",
            "params": GENERIC_DECISION_FIXTURE["params"],
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        assert "result" in response
        assert "Decision cancellation listener failed" in caplog.text
    finally:
        remove()
        remove_cancellation()
        await client.close()


async def test_generic_decision_accepts_a_plain_dict_result() -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    wire_result = GENERIC_DECISION_FIXTURE["results"][0]
    remove = register_decision_handler(client, lambda *_: wire_result)
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "decision.request",
            "params": GENERIC_DECISION_FIXTURE["params"],
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        assert response == {"jsonrpc": "2.0", "id": 1, "result": wire_result}
    finally:
        remove()
        await client.close()


@pytest.mark.parametrize(("returned", "name"), [(None, "NoneType"), ("answer", "str")])
async def test_generic_decision_names_an_unusable_callback_result(
    returned: object, name: str
) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    remove = register_decision_handler(client, cast(DecisionCallback, lambda *_: returned))
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "decision.request",
            "params": GENERIC_DECISION_FIXTURE["params"],
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        assert (
            f"Decision callback must return a DecisionResult or a dict of its fields, not {name}"
        ) in cast(str, cast(JSON, response["error"])["message"])
    finally:
        remove()
        await client.close()


@pytest.mark.parametrize(
    "choice, score_id, error",
    [
        ("first-only", "shared", None),
        ("shared", "first-only", None),
        ("second-only", "shared", "Answered choice"),
        ("shared", "second-only", "Probability ID"),
    ],
)
async def test_generic_decision_scopes_criteria_to_the_answered_question(
    choice: str, score_id: str, error: str | None
) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    result = {
        "answers": {
            "first": {
                "type": "choice",
                "choice": choice,
                "probabilities": {"first-only": 0.5, "shared": 0.5, score_id: 0.5},
            },
            "second": {"type": "choice", "choice": "shared"},
        }
    }
    remove = register_decision_handler(client, lambda *_: DecisionResult.model_validate(result))
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "decision.request",
            "params": {
                "state": [{"type": "text", "text": "Page"}],
                "questions": {
                    question_id: {
                        "type": "choice",
                        "instructions": "Pick",
                        "criteria": {f"{question_id}-only": None, "shared": None},
                    }
                    for question_id in ("first", "second")
                },
            },
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        if error is not None:
            assert error in cast(str, cast(JSON, response["error"])["message"])
        else:
            assert response["result"] == result
    finally:
        remove()
        await client.close()


@pytest.mark.parametrize("injected", [False, True])
async def test_generic_decision_snapshots_question_ids_types_and_criteria(injected: bool) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)

    def decide(request: DecisionRequest, _: DecisionContext) -> DecisionResult:
        question = request.questions["Target_ID-1"]
        assert isinstance(question, models.DecisionChoiceQuestion)
        assert isinstance(request.questions, dict)
        request.questions["injected"] = question
        question.criteria["injected-choice"] = None
        # Even bypassing assignment validation must not alter the original question type.
        object.__setattr__(request.questions["Match_Exists-2"], "type", "choice")
        result = DecisionResult.model_validate(GENERIC_DECISION_FIXTURE["results"][0])
        if injected:
            result.answers["injected"] = result.answers.pop("Target_ID-1")
        return result

    remove = register_decision_handler(client, decide)
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "decision.request",
            "params": GENERIC_DECISION_FIXTURE["params"],
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        if injected:
            assert "supplied questions" in cast(str, cast(JSON, response["error"])["message"])
        else:
            assert response["result"] == GENERIC_DECISION_FIXTURE["results"][0]
    finally:
        remove()
        await client.close()


@pytest.mark.parametrize("probability", [1.1, -0.1])
async def test_generic_decision_revalidates_mutated_result_probabilities(
    probability: float,
) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)

    def decide(request: DecisionRequest, _: DecisionContext) -> DecisionResult:
        assert request.metadata is not None
        assert request.metadata.model_dump(exclude_unset=True) == {"source": "waitForReady"}
        result = DecisionResult.model_validate(GENERIC_DECISION_FIXTURE["results"][0])
        answer = result.answers["Target_ID-1"].root
        assert isinstance(answer, models.DecisionChoiceAnswer)
        assert answer.probabilities is not None
        answer.probabilities["Billing_Save-1"] = probability
        return result

    remove = register_decision_handler(client, decide)
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "decision.request",
            "params": {
                **GENERIC_DECISION_FIXTURE["params"],
                "metadata": {"source": "waitForReady"},
            },
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        assert "error" in response
        assert cast(JSON, response["error"])["data"] == {"name": "ValidationError"}
    finally:
        remove()
        await client.close()


PROBABILITY_CASES = json.loads(
    (Path(__file__).parents[2] / "protocol/tests/fixtures/decision-probabilities.json").read_text()
)


@pytest.mark.parametrize("case", PROBABILITY_CASES, ids=lambda case: case["name"])
async def test_choice_probability_distributions(case: dict[str, object]) -> None:
    transport = QueueTransport()
    client = RPCClient(transport)
    result = {
        "answers": {
            "target": {
                "type": "choice",
                "choice": case["choice"],
                "confidence": 0,
                **({"probabilities": case["probabilities"]} if "probabilities" in case else {}),
            },
            "match": {"type": "boolean", "probability": 0.2},
        }
    }
    remove = register_decision_handler(client, lambda *_: DecisionResult.model_validate(result))
    try:
        await transport.incoming.put({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "decision.request",
            "params": {
                "state": [{"type": "text", "text": "Page"}],
                "questions": {
                    "target": {
                        "type": "choice",
                        "instructions": "Pick",
                        "criteria": {id: None for id in cast(list[str], case["criteria"])},
                    },
                    "match": {"type": "boolean", "instructions": "Match?"},
                },
            },
        })
        response = await asyncio.wait_for(transport.outgoing.get(), 1)
        if "error" in case:
            assert cast(str, case["error"]) in cast(str, cast(JSON, response["error"])["message"])
        else:
            assert response["result"] == result
    finally:
        remove()
        await client.close()
