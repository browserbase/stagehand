import json
from pathlib import Path

import pytest
from pydantic import BaseModel, ValidationError

from stagehand._generated import models

FIXTURES = json.loads(
    (Path(__file__).parents[2] / "protocol/tests/fixtures/prompt-locators.json").read_text()
)
ACTIONS = [
    (models.LocatorClickParams, {}),
    (models.LocatorHoverParams, {}),
    (models.LocatorFillParams, {"value": "hello"}),
    (models.LocatorTypeParams, {"text": "hello"}),
    (models.LocatorScrollToParams, {"percent": "bottom"}),
    (models.LocatorSendClickEventParams, {}),
    (models.LocatorSelectOptionParams, {"values": ["pro"]}),
    (models.LocatorSetInputFilesParams, {"files": [{"name": "test.txt", "data": "aGk="}]}),
]


@pytest.mark.parametrize(("model", "fields"), ACTIONS)
@pytest.mark.parametrize("case", FIXTURES["valid"], ids=lambda case: case["name"])
def test_prompt_action_round_trip(
    model: type[BaseModel], fields: dict[str, object], case: dict[str, object]
) -> None:
    value = {"page_id": "page-1", "prompt": case["prompt"], "options": {"timeout": 123}, **fields}
    assert model.model_validate(value).model_dump(exclude_unset=True) == value


@pytest.mark.parametrize(("model", "fields"), ACTIONS)
@pytest.mark.parametrize("case", FIXTURES["invalid"], ids=lambda case: case["name"])
def test_prompt_action_rejects_invalid_queries(
    model: type[BaseModel], fields: dict[str, object], case: dict[str, object]
) -> None:
    with pytest.raises(ValidationError):
        model.model_validate({"page_id": "page-1", "prompt": case["prompt"], **fields})


@pytest.mark.parametrize(("model", "fields"), ACTIONS)
@pytest.mark.parametrize("extra", [{"nth": 0}, {"selector": "button"}, {"chain": {"steps": []}}])
def test_prompt_action_rejects_mixed_descriptors(
    model: type[BaseModel], fields: dict[str, object], extra: dict[str, object]
) -> None:
    with pytest.raises(ValidationError):
        model.model_validate({"page_id": "p", "prompt": {"value": "save"}, **fields, **extra})


def test_prompt_query_rejects_null_prefix_assignment() -> None:
    query = models.PromptLocatorQuery(value="save")
    with pytest.raises(ValidationError):
        query.prefix = None


def test_prompt_queries_are_rejected_in_non_action_inputs() -> None:
    descriptor = {"page_id": "p", "prompt": {"value": "save"}}
    for model in (
        models.LocatorParams,
        models.LocatorHighlightParams,
        models.LocatorRequestDescriptor,
    ):
        with pytest.raises(ValidationError):
            model.model_validate(descriptor)
    with pytest.raises(ValidationError):
        models.PageScreenshotOptions.model_validate({"mask": [descriptor]})
    for model in (models.ActOptions, models.ObserveOptions, models.ExtractOptions):
        with pytest.raises(ValidationError):
            model.model_validate({"locator": {"prompt": {"value": "save"}}})
