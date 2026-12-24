from __future__ import annotations

import json
from types import UnionType
from typing import (
    Annotated,
    Any,
    NotRequired,
    Required,
    Union,
    cast,
    get_args,
    get_origin,
    get_type_hints,
    is_typeddict,
)

import pytest
from pydantic import BaseModel, ValidationError

from stagehand import client_models, client_types
from stagehand._generated.models import DecisionModelConfig
from stagehand.client_models import (
    BrowserbaseConnectOptions,
    StagehandClientCreateConfig,
    StagehandClientLoggingConfig,
    _cache_config,
)
from stagehand.client_types import Cache


def _normalized_type(annotation: object) -> object:
    origin = get_origin(annotation)
    if origin in (Annotated, NotRequired, Required):
        return _normalized_type(get_args(annotation)[0])
    if origin in (Union, UnionType):
        members = frozenset(
            _normalized_type(member) for member in get_args(annotation) if member is not type(None)
        )
        return next(iter(members)) if len(members) == 1 else ("union", members)
    module = getattr(annotation, "__module__", "")
    name = getattr(annotation, "__name__", "")
    if is_typeddict(annotation) and module == "stagehand._generated.input_types":
        return ("protocol", name)
    if is_typeddict(annotation):
        typed_dict = cast(Any, annotation)
        hints = get_type_hints(typed_dict, include_extras=True)
        return (
            "mapping",
            frozenset(
                (
                    name,
                    name in typed_dict.__required_keys__,
                    _normalized_type(field_type),
                )
                for name, field_type in hints.items()
            ),
        )
    if isinstance(annotation, type) and issubclass(annotation, BaseModel):
        if module == "stagehand._generated.models" and name not in {
            "Caching",
            "Caching1",
        }:
            return ("protocol", name)
        if annotation.__pydantic_root_model__:
            return _normalized_type(annotation.model_fields["root"].annotation)
        return (
            "mapping",
            frozenset(
                (name, field.is_required(), _normalized_type(field.annotation))
                for name, field in annotation.model_fields.items()
            ),
        )
    if origin is not None:
        return (origin, tuple(_normalized_type(member) for member in get_args(annotation)))
    if isinstance(annotation, (list, tuple)):
        return tuple(_normalized_type(member) for member in annotation)
    return annotation


@pytest.mark.parametrize(
    ("input_name", "model_name"),
    [
        ("BrowserbaseConnectOptions", "BrowserbaseConnectOptions"),
        ("CacheOptions", "CacheOptions"),
        ("ClientLLM", "ClientLLM"),
        ("ClientDecisionModel", "ClientDecisionModel"),
        ("LocalBrowserConnectOptions", "LocalBrowserConnectOptions"),
        ("LocalBrowserLaunchOptions", "LocalBrowserLaunchOptions"),
        ("LocalProxyConfig", "LocalProxyConfig"),
        ("LocalViewport", "LocalViewport"),
        ("StagehandClientCreateConfig", "StagehandClientCreateConfig"),
        ("StagehandClientLoggingConfig", "StagehandClientLoggingConfig"),
    ],
)
def test_client_typed_dicts_match_runtime_model_fields(
    input_name: str,
    model_name: str,
) -> None:
    input_type = getattr(client_types, input_name, None)
    model_type = getattr(client_models, model_name, None)

    assert is_typeddict(input_type), f"missing client TypedDict {input_name}"
    assert isinstance(model_type, type) and issubclass(model_type, BaseModel), (
        f"missing client runtime model {model_name}"
    )
    input_typed_dict = cast(Any, input_type)
    assert set(input_typed_dict.__annotations__) == set(model_type.model_fields)
    assert input_typed_dict.__required_keys__ == frozenset(
        name for name, field in model_type.model_fields.items() if field.is_required()
    )
    input_hints = get_type_hints(input_typed_dict, include_extras=True)
    for field_name, model_field in model_type.model_fields.items():
        assert _normalized_type(input_hints[field_name]) == _normalized_type(
            model_field.annotation
        ), f"{input_name}.{field_name} does not match {model_name}.{field_name}"


def test_cache_config_omits_an_explicit_none_threshold() -> None:
    cache = cast(Cache, {"threshold": None})

    assert _cache_config(cache) == {}


def test_create_configuration_rejects_unknown_options() -> None:
    with pytest.raises(ValidationError, match="extra_forbidden"):
        StagehandClientCreateConfig.model_validate({"unknown": True})


@pytest.mark.parametrize("timeout", [True, 9_007_199_254_740_992])
def test_create_configuration_rejects_invalid_dom_settle_timeouts(timeout: object) -> None:
    with pytest.raises(ValidationError):
        StagehandClientCreateConfig.model_validate({"dom_settle_timeout_ms": timeout})


def test_create_configuration_uses_default_logging() -> None:
    config = StagehandClientCreateConfig.model_validate({})

    assert config.logging == StagehandClientLoggingConfig(level="info", format="pretty")


def test_browserbase_connect_configuration_uses_default_base_url() -> None:
    config = BrowserbaseConnectOptions.model_validate({
        "api_key": "bb-key",
        "session_id": "session-id",
    })

    assert config.base_url == "https://api.browserbase.com"


def test_create_logging_accepts_json_output_and_a_structured_callback() -> None:
    def on_log(_: object) -> None:
        pass

    config = StagehandClientCreateConfig.model_validate({
        "logging": {
            "level": "debug",
            "format": "json",
            "on_log": on_log,
        }
    })

    assert config.logging.level == "debug"
    assert config.logging.format == "json"
    assert config.logging.on_log is on_log


@pytest.mark.parametrize("mode", ["python", "json", "assignment"])
@pytest.mark.parametrize(
    "headers",
    [
        {"Authorization": "dummy-secret\r\nInjected: 1"},
        {"Authorization": "dummy-secret\xe9"},
        {"Authorization": " dummy-secret"},
        {"Authorization": "dummy-secret\t"},
        {"dummy-secret invalid name": "value"},
        {"Authorization": ["dummy-secret"]},
        "dummy-secret",
    ],
)
def test_local_connect_model_redacts_header_errors(mode: str, headers: object) -> None:
    options = {"cdp_url": "https://gateway", "headers": headers}
    with pytest.raises(ValidationError) as error:
        if mode == "python":
            client_models.LocalBrowserConnectOptions.model_validate(options)
        elif mode == "json":
            client_models.LocalBrowserConnectOptions.model_validate_json(json.dumps(options))
        else:
            model = client_models.LocalBrowserConnectOptions(cdp_url="https://gateway")
            model.headers = cast(Any, headers)

    assert "dummy-secret" not in str(error.value)
    assert "dummy-secret" not in repr(error.value.errors())
    assert "dummy-secret" not in error.value.json()
    details = error.value.errors()
    assert len(details) == 1
    assert details[0]["loc"] == ("headers",)
    assert details[0]["input"] == "[redacted]"
    assert "valid HTTP header names" in details[0]["msg"]


@pytest.mark.parametrize("value", ["", "Bearer dummy-secret", "a b", "a\tb", "!~"])
def test_local_connect_model_preserves_valid_header_values(value: str) -> None:
    headers = {"X-Api-Key": value}
    model = client_models.LocalBrowserConnectOptions(cdp_url="https://gateway", headers=headers)
    assert model.headers == {"X-Api-Key": value}
    assert headers == {"X-Api-Key": value}


@pytest.mark.parametrize(
    "value",
    [
        {"source": "client"},
        {"choose": lambda *_: None},
        {"decide": "invalid"},
        {"decide": lambda *_: None, "api_key": "secret"},
    ],
)
def test_invalid_decision_configuration_is_rejected(value: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        StagehandClientCreateConfig.model_validate({"decision_model": value})


@pytest.mark.parametrize(
    "value",
    [
        {"model_name": "typesafe-ai/jev-latest"},
        {"model_name": "anthropic/claude-haiku-4-5-20251001", "api_key": "test-key"},
    ],
)
def test_decision_model_config_is_accepted(value: dict[str, object]) -> None:
    config = StagehandClientCreateConfig.model_validate({"decision_model": value})
    assert isinstance(config.decision_model, DecisionModelConfig)
    assert config.decision_model.model_dump(exclude_unset=True) == value


@pytest.mark.parametrize(
    "value",
    [
        {"model_name": "groq/some-model"},
        {"model_name": "gpt-6-luna"},
        {"api_key": "test-key"},
        {"model_name": "openai/gpt-6-luna", "supports": ["choice"]},
        {"model_name": "openai/gpt-6-luna", "decide": lambda *_: None},
    ],
)
def test_invalid_decision_model_config_is_rejected(value: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        StagehandClientCreateConfig.model_validate({"decision_model": value})


@pytest.mark.parametrize(
    "fields",
    [
        {"supports": []},
        {"supports": ["score"]},
        {"supports": None},
        {"limits": None},
        {"limits": {"max_choices": 0}},
        {"limits": {"max_choices": 1.5}},
        {"limits": {"max_choices": True}},
        {"limits": {"max_choices": None}},
        {"limits": {"max_questions": -1}},
        {"limits": {"max_questions": float("inf")}},
        {"limits": {"max_tokens": 1000}},
    ],
)
def test_invalid_decision_capabilities_are_rejected(fields: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        client_models.ClientDecisionModel.model_validate({"decide": lambda *_: None, **fields})


def test_decision_capabilities_default_independently_and_preserve_declared_limits() -> None:
    first = client_models.ClientDecisionModel.model_validate({"decide": lambda *_: None})
    second = client_models.ClientDecisionModel.model_validate({"decide": lambda *_: None})
    assert first.supports == ["choice", "boolean"]
    assert first.model_dump(exclude={"decide"}, exclude_unset=True) == {
        "supports": ["choice", "boolean"]
    }
    first.supports.pop()
    assert second.supports == ["choice", "boolean"]
    configured = client_models.ClientDecisionModel.model_validate({
        "decide": lambda *_: None,
        "supports": ["boolean"],
        "limits": {"max_choices": 255, "max_questions": 400},
    })
    assert configured.model_dump(mode="json", exclude={"decide"}, exclude_unset=True) == {
        "supports": ["boolean"],
        "limits": {"max_choices": 255, "max_questions": 400},
    }
    with pytest.raises(ValidationError):
        configured.limits = None
    with pytest.raises(ValidationError):
        configured.supports = []
