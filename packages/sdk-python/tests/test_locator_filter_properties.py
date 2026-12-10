from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, cast

import jsonschema
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st
from pydantic import ValidationError

from stagehand._generated import models
from stagehand.page import Page
from stagehand.rpc_client import RPCClient
from stagehand.stagehand import _serialize_locator

from ._support import RecordingRPCClient

PROTOCOL_SCHEMA = json.loads((Path(__file__).parents[2] / "protocol/stagehand.v4.json").read_text())

LOCATOR_REQUEST_VALIDATOR = jsonschema.Draft202012Validator({
    "$defs": PROTOCOL_SCHEMA["$defs"],
    "$ref": "#/$defs/LocatorRequestDescriptor",
})

FILTER_TEXT = st.one_of(
    st.text(max_size=40),
    st.sampled_from([
        "",
        " ",
        "\t\n",
        "Billing >> 保存",
        "xpath=//button",
        "/regex/gi",
        "\u200b\u00ad",
    ]),
)

OPTIONAL_FILTER_TEXT = st.one_of(st.none(), FILTER_TEXT)


def _filter_op() -> st.SearchStrategy[tuple[str, dict[str, str | None]]]:
    return st.builds(
        lambda has_text, has_not_text: (
            "filter",
            {"has_text": has_text, "has_not_text": has_not_text},
        ),
        OPTIONAL_FILTER_TEXT,
        OPTIONAL_FILTER_TEXT,
    )


def _step_op() -> st.SearchStrategy[tuple[str, Any]]:
    return st.one_of(
        _filter_op(),
        st.builds(lambda idx: ("nth", idx), st.integers(min_value=0, max_value=10)),
        st.just(("first", None)),
        st.builds(
            lambda sel: ("locator", sel),
            st.sampled_from(["button", ".row", "span", "#target"]),
        ),
        st.builds(
            lambda txt, exact: ("get_by_text", (txt, exact)),
            FILTER_TEXT,
            st.booleans(),
        ),
    )


@settings(max_examples=120, deadline=None)
@given(
    has_text=OPTIONAL_FILTER_TEXT,
    has_not_text=OPTIONAL_FILTER_TEXT,
)
def test_filter_none_omission_and_empty_string_preservation(
    has_text: str | None, has_not_text: str | None
) -> None:
    recording = RecordingRPCClient()
    page = Page(cast(RPCClient, recording), models.PageRef(page_id="page-1"))
    cards = page.locator(".card")

    filtered = cards.filter(has_text=has_text, has_not_text=has_not_text)
    dumped = filtered.descriptor.model_dump(mode="json", exclude_unset=True)

    expected_step: dict[str, object] = {"type": "filter"}
    if has_text is not None:
        expected_step["has_text"] = has_text
    if has_not_text is not None:
        expected_step["has_not_text"] = has_not_text

    assert dumped == {
        "page_id": "page-1",
        "chain": {
            "steps": [
                {"type": "query", "selector": {"kind": "css", "value": ".card"}},
                expected_step,
            ]
        },
    }

    if has_text is None and has_not_text is None:
        assert filtered.descriptor == cards.filter().descriptor

    # Wire JSON must satisfy the canonical protocol JSON Schema
    LOCATOR_REQUEST_VALIDATOR.validate(dumped)
    assert recording.calls == []


@settings(max_examples=120, deadline=None)
@given(
    base_selector=st.sampled_from([".card", "section", "ul > li"]),
    initial_nth=st.one_of(st.none(), st.integers(min_value=0, max_value=5)),
    ops=st.lists(_step_op(), min_size=1, max_size=6),
)
def test_filter_chaining_immutability_order_and_schema_parity(
    base_selector: str,
    initial_nth: int | None,
    ops: list[tuple[str, Any]],
) -> None:
    recording = RecordingRPCClient()
    page = Page(cast(RPCClient, recording), models.PageRef(page_id="page-p"))
    root = page.locator(base_selector)
    if initial_nth is not None:
        root = root.nth(initial_nth)

    expected_steps: list[dict[str, object]] = [
        {"type": "query", "selector": {"kind": "css", "value": base_selector}},
    ]
    if initial_nth is not None:
        expected_steps.append({"type": "nth", "index": initial_nth})

    is_chain = False
    current = root
    snapshots = [(root, root.descriptor.model_dump(mode="json", exclude_unset=True))]

    for kind, arg in ops:
        if kind == "filter":
            current = current.filter(has_text=arg["has_text"], has_not_text=arg["has_not_text"])
            is_chain = True
            step: dict[str, object] = {"type": "filter"}
            if arg["has_text"] is not None:
                step["has_text"] = arg["has_text"]
            if arg["has_not_text"] is not None:
                step["has_not_text"] = arg["has_not_text"]
            expected_steps.append(step)
        elif kind == "nth":
            current = current.nth(arg)
            if is_chain:
                expected_steps.append({"type": "nth", "index": arg})
            else:
                if expected_steps and expected_steps[-1].get("type") == "nth":
                    expected_steps.pop()
                expected_steps.append({"type": "nth", "index": arg})
        elif kind == "first":
            current = current.first()
            if is_chain:
                expected_steps.append({"type": "nth", "index": 0})
            else:
                if expected_steps and expected_steps[-1].get("type") == "nth":
                    expected_steps.pop()
                expected_steps.append({"type": "nth", "index": 0})
        elif kind == "locator":
            current = current.locator(arg)
            is_chain = True
            expected_steps.append({"type": "query", "selector": {"kind": "css", "value": arg}})
        elif kind == "get_by_text":
            txt, exact = arg
            current = current.get_by_text(txt, exact=exact)
            is_chain = True
            expected_steps.append({
                "type": "query",
                "selector": {"kind": "textMatch", "value": txt, "exact": exact},
            })

        wire = current.descriptor.model_dump(mode="json", exclude_unset=True)
        if is_chain:
            assert wire == {"page_id": "page-p", "chain": {"steps": expected_steps}}

        # Round-trip through Pydantic LocatorParams, AI options, screenshot mask, and JSON Schema
        LOCATOR_REQUEST_VALIDATOR.validate(wire)
        parsed = models.LocatorParams.model_validate(wire)
        assert parsed.model_dump(mode="json", exclude_unset=True) == wire

        if is_chain:
            serialized = _serialize_locator(current, "page-p", "act")
            assert serialized.model_dump(mode="json", exclude_unset=True) == {
                "chain": {"steps": expected_steps}
            }
            with pytest.raises(TypeError, match="target page"):
                _serialize_locator(current, "other-page", "act")

        snapshots.append((current, wire))

    # Verify strict immutability of all prior branches
    for loc, expected_wire in snapshots:
        assert loc.descriptor.model_dump(mode="json", exclude_unset=True) == expected_wire
    assert recording.calls == []


@settings(max_examples=80, deadline=None)
@given(
    field=st.sampled_from(["has_text", "has_not_text"]),
    bad_value=st.one_of(
        st.integers(),
        st.booleans(),
        st.floats(allow_nan=True, allow_infinity=True),
        st.lists(st.text(max_size=5), max_size=3),
        st.dictionaries(st.text(max_size=5), st.text(max_size=5), max_size=2),
        st.builds(re.compile, st.sampled_from(["Billing", "a+b", "^test$"])),
    ),
)
def test_filter_rejects_non_string_values_and_null_wire_fields(
    field: str, bad_value: object
) -> None:
    recording = RecordingRPCClient()
    cards = Page(cast(RPCClient, recording), models.PageRef(page_id="p")).locator(".card")

    with pytest.raises(ValidationError):
        cards.filter(**{field: cast(str, bad_value)})

    with pytest.raises(ValidationError):
        models.LocatorFilterStep.model_validate({"type": "filter", field: bad_value})

    with pytest.raises(ValidationError, match="text filters cannot be null"):
        models.LocatorFilterStep.model_validate({"type": "filter", field: None})

    step = models.LocatorFilterStep(type="filter")
    with pytest.raises(ValidationError, match="text filters cannot be null"):
        setattr(step, field, None)

    assert recording.calls == []


@settings(max_examples=60, deadline=None)
@given(
    has_text=OPTIONAL_FILTER_TEXT,
    has_not_text=OPTIONAL_FILTER_TEXT,
    extra_key=st.text(min_size=1, max_size=16).filter(
        lambda k: k not in {"type", "has_text", "has_not_text"}
    ),
)
def test_filter_rejects_unknown_keys_and_leading_filter_chains(
    has_text: str | None,
    has_not_text: str | None,
    extra_key: str,
) -> None:
    step_dict: dict[str, object] = {"type": "filter"}
    if has_text is not None:
        step_dict["has_text"] = has_text
    if has_not_text is not None:
        step_dict["has_not_text"] = has_not_text

    # Extra keys forbidden on LocatorFilterStep
    with pytest.raises(ValidationError):
        models.LocatorFilterStep.model_validate({**step_dict, extra_key: "value"})

    # Chain cannot start with a filter step
    with pytest.raises(ValidationError, match="locator chains must start with a query"):
        models.LocatorChain.model_validate({"steps": [step_dict]})

    # Empty step list rejected
    with pytest.raises(ValidationError):
        models.LocatorChain.model_validate({"steps": []})
