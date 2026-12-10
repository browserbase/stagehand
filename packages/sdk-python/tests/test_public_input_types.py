import inspect
from collections.abc import Callable, Mapping
from types import UnionType
from typing import Union, get_args, get_origin, get_type_hints, is_typeddict

import pytest

from stagehand import (
    ActionInput,
    BrowserbaseBrowserSettings,
    BrowserbaseProxyConfig,
    BrowserContext,
    CacheOptions,
    CookieParam,
    DecisionBooleanQuestion,
    DecisionChoiceQuestion,
    DecisionQuestion,
    DecisionRequest,
    DecisionStatePart,
    DecisionTextStatePart,
    DomainPolicyInput,
    ExperimentalDecisions,
    ExperimentalDecisionsConfig,
    ExternalProxyConfig,
    Locator,
    ModelConfig,
    Page,
    PageDragAndDropRoutePoint,
    PageScreenshotClip,
    RgbaColor,
    Stagehand,
    StagehandClientLoggingConfig,
    TelemetryConfig,
    ToolsAddedListener,
    ToolsRemovedListener,
    WebMCPTool,
    WebMCPToolIdentity,
    browserbase,
)


def test_tool_hooks_expose_concrete_callback_types() -> None:
    assert get_type_hints(Page.on_tools_added)["listener"] == ToolsAddedListener
    assert get_type_hints(Page.on_tools_removed)["listener"] == ToolsRemovedListener
    assert get_args(ToolsAddedListener)[0] == [list[WebMCPTool]]
    assert get_args(ToolsRemovedListener)[0] == [list[WebMCPToolIdentity]]


def test_decision_request_exposes_concrete_public_models() -> None:
    assert DecisionQuestion == DecisionChoiceQuestion | DecisionBooleanQuestion
    assert DecisionStatePart is DecisionTextStatePart
    assert get_type_hints(DecisionRequest)["questions"] == Mapping[str, DecisionQuestion]
    request = DecisionRequest(
        state=(DecisionTextStatePart(type="text", text="[7] Save"),),
        questions={
            "target": DecisionChoiceQuestion(
                type="choice", instructions="Pick", criteria={"7": None}
            ),
            "match": DecisionBooleanQuestion(type="boolean", instructions="Match?"),
        },
    )
    assert request.state[0].text == "[7] Save"
    question = request.questions["target"]
    assert isinstance(question, DecisionChoiceQuestion)
    assert question.criteria == {"7": None}
    assert request.questions["match"].type == "boolean"


def _is_typed_dict_shape(value: object) -> bool:
    if is_typeddict(value):
        return True
    return get_origin(value) in (Union, UnionType) and all(
        _is_typed_dict_shape(member) for member in get_args(value)
    )


@pytest.mark.parametrize(
    "input_type",
    [
        ActionInput,
        BrowserbaseBrowserSettings,
        BrowserbaseProxyConfig,
        CacheOptions,
        CookieParam,
        DomainPolicyInput,
        ExperimentalDecisionsConfig,
        ExternalProxyConfig,
        ModelConfig,
        PageDragAndDropRoutePoint,
        PageScreenshotClip,
        RgbaColor,
        StagehandClientLoggingConfig,
        TelemetryConfig,
    ],
)
def test_public_structured_inputs_are_typed_dictionary_shapes(input_type: object) -> None:
    assert _is_typed_dict_shape(input_type)


@pytest.mark.parametrize(
    "method",
    [
        Stagehand.create,
        Stagehand.act,
        Stagehand.observe,
        Stagehand.extract,
        pytest.param(ExperimentalDecisions.act, id="experimental_decisions.act"),
        pytest.param(ExperimentalDecisions.observe, id="experimental_decisions.observe"),
        pytest.param(ExperimentalDecisions.extract, id="experimental_decisions.extract"),
        BrowserContext.add_cookies,
        BrowserContext.set_domain_policy,
        Locator.highlight,
        Page.goto,
        Page.screenshot,
        browserbase.launch,
    ],
)
def test_typed_dictionary_inputs_do_not_replace_explicit_parameters_with_kwargs(
    method: Callable[..., object],
) -> None:
    assert all(
        parameter.kind is not inspect.Parameter.VAR_KEYWORD
        for parameter in inspect.signature(method).parameters.values()
    )
