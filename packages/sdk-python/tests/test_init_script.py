from pathlib import Path
from typing import Literal, cast

import pytest

from stagehand._generated.models import ContextVoidResult, PageRef, PageVoidResult
from stagehand.browser_context import BrowserContext
from stagehand.page import Page
from stagehand.rpc_client import RPCClient

from ._support import RecordingRPCClient


@pytest.mark.parametrize("target", ["page", "context"])
async def test_add_init_script_sends_utf8_file_contents_on_non_utf8_systems(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: Literal["page", "context"]
) -> None:
    source = tmp_path / "init.js"
    script = 'globalThis.greeting = "こんにちは";'
    source.write_text(script, encoding="utf-8")
    read_text = Path.read_text

    def read_with_ascii_default(path: Path, encoding: str | None = None) -> str:
        return read_text(path, encoding=encoding or "ascii")

    monkeypatch.setattr(Path, "read_text", read_with_ascii_default)
    method = f"{target}.add_init_script"
    result = PageVoidResult(ok=True) if target == "page" else ContextVoidResult(ok=True)
    recording = RecordingRPCClient({method: result})
    rpc = cast(RPCClient, recording)

    async def close() -> None:
        pass

    owner = Page(rpc, PageRef(page_id="page-1")) if target == "page" else BrowserContext(rpc, close)
    await owner.add_init_script(source)

    assert [call[0] for call in recording.calls] == [method]
    assert recording.calls[0][1].model_dump()["source"] == f"{script}\n//# sourceURL={source}"
