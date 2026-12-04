import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from stagehand._generated import models

FIXTURE = json.loads(
    (Path(__file__).parents[2] / "protocol/tests/fixtures/decision-wire.json").read_text()
)


@pytest.mark.parametrize(
    "choices",
    [FIXTURE["params"]["choices"], *[case["choices"] for case in FIXTURE["choiceSets"]]],
    ids=["described", *[case["name"] for case in FIXTURE["choiceSets"]]],
)
def test_selection_task_round_trips_without_changing_evidence_or_ids(
    choices: list[dict[str, object]],
) -> None:
    wire = {**FIXTURE["params"], "choices": choices}
    params = models.DecisionChooseParams.model_validate(wire)
    assert params.model_dump(mode="json", exclude_unset=True) == wire


@pytest.mark.parametrize("result", FIXTURE["results"])
def test_outcomes_preserve_usage_and_diagnostics(result: dict[str, object]) -> None:
    parsed = models.DecisionChooseResult.model_validate(result)
    assert parsed.model_dump(mode="json", exclude_unset=True) == result


@pytest.mark.parametrize("params", FIXTURE["cancellations"])
def test_cancellation_preserves_request_ids(params: dict[str, object]) -> None:
    parsed = models.DecisionCancelParams.model_validate(params)
    assert parsed.model_dump(mode="json", exclude_unset=True) == params


@pytest.mark.parametrize(
    "fields",
    [
        {"input": ""},
        {"instructions": ""},
        {"choices": []},
        {"choices": [{"id": "", "description": "Save"}]},
        {"choices": [{"id": "1", "description": ""}]},
        {"choices": [{"id": "1", "description": None}]},
        {"choices": [{"id": "1", "description": 42}]},
        {"choices": [{"id": "1"}, {"id": "1", "description": "Duplicate"}]},
        {"choices": [FIXTURE["params"]["choices"][0]] * 2},
        {"input": None},
        {"timeout_ms": -1},
        {"timeout_ms": None},
        {"action": "click"},
        {"prompt": "Save"},
        {"candidates": FIXTURE["params"]["choices"]},
    ],
)
def test_invalid_requests_are_rejected(fields: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        models.DecisionChooseParams.model_validate({**FIXTURE["params"], **fields})


@pytest.mark.parametrize("parsed", [False, True])
def test_duplicate_ids_are_rejected_after_sequence_parsing(parsed: bool) -> None:
    choice = FIXTURE["params"]["choices"][0]
    if parsed:
        choice = models.DecisionChoice.model_validate(choice)
    with pytest.raises(ValidationError, match="IDs must be unique"):
        models.DecisionChooseParams.model_validate({
            **FIXTURE["params"],
            "choices": (choice, choice),
        })


def test_request_has_no_provider_choice_cap_or_required_timeout() -> None:
    params = {key: value for key, value in FIXTURE["params"].items() if key != "timeout_ms"}
    params["choices"] = [{"id": str(i), "description": "Save"} for i in range(300)]
    result = models.DecisionChooseParams.model_validate(params)
    assert result.model_dump(exclude_unset=True) == params


@pytest.mark.parametrize(
    "result",
    [
        {"status": "answered"},
        {"status": "answered", "id": ""},
        {"status": "answered", "id": ["Billing_Save-1"]},
        {"status": "selected", "id": "Billing_Save-1"},
        {"status": "no_match"},
        {"status": "no_match", "id": "Billing_Save-1"},
        {"status": "refused", "id": "Billing_Save-1"},
        {"status": "refused", "usage": {"input_tokens": -1}},
        {"status": "refused", "usage": {"output_tokens": 1.5}},
        {"status": "refused", "usage": {"input_tokens": None}},
        {"status": "refused", "usage": None},
        {"status": "refused", "diagnostics": None},
        {"status": "answered", "value": True},
    ],
)
def test_invalid_outcomes_are_rejected(result: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        models.DecisionChooseResult.model_validate(result)


def test_assignment_cannot_introduce_null_options() -> None:
    params = models.DecisionChooseParams.model_validate(FIXTURE["params"])
    with pytest.raises(ValidationError):
        params.timeout_ms = None
    result = models.DecisionRefusedResult(status="refused")
    with pytest.raises(ValidationError):
        result.usage = None
    with pytest.raises(ValidationError):
        result.diagnostics = None
    usage = models.DecisionUsage()
    with pytest.raises(ValidationError):
        usage.input_tokens = None


def test_capability_reference_cannot_include_provider_secrets() -> None:
    assert models.ClientDecisionModelReference.model_validate({
        "source": "client",
        "supports": ["choice", "boolean"],
    }).model_dump(exclude_unset=True) == {"source": "client", "supports": ["choice", "boolean"]}
    with pytest.raises(ValidationError):
        models.ClientDecisionModelReference.model_validate({
            "source": "client",
            "supports": ["choice", "boolean"],
            "api_key": "secret",
        })


def test_choice_constructor_omits_absent_description() -> None:
    choice = models.DecisionChoice(id="route")
    assert choice.model_dump(mode="json", exclude_unset=True) == {"id": "route"}
    choice.description = "Route to support"
    assert choice.model_dump(mode="json", exclude_unset=True) == {
        "id": "route",
        "description": "Route to support",
    }
    with pytest.raises(ValidationError):
        choice.description = None
    assert choice.description == "Route to support"
    with pytest.raises(ValidationError):
        choice.description = ""


GENERIC_REQUEST = FIXTURE["request"]["params"]


def test_generic_request_preserves_evidence_and_ids() -> None:
    parsed = models.DecisionRequestParams.model_validate(GENERIC_REQUEST)
    assert parsed.model_dump(mode="json", exclude_unset=True) == GENERIC_REQUEST


@pytest.mark.parametrize("result", FIXTURE["request"]["results"])
def test_generic_answers_preserve_ids_usage_and_diagnostics(result: dict[str, object]) -> None:
    parsed = models.DecisionRequestResult.model_validate(result)
    assert parsed.model_dump(mode="json", exclude_unset=True) == result


@pytest.mark.parametrize("parsed", [False, True])
def test_generic_duplicate_question_ids_are_rejected(parsed: bool) -> None:
    question = GENERIC_REQUEST["questions"][0]
    if parsed:
        question = models.DecisionQuestion.model_validate(question)
    with pytest.raises(ValidationError, match="question IDs must be unique"):
        models.DecisionRequestParams.model_validate({
            **GENERIC_REQUEST,
            "questions": (question, question),
        })


@pytest.mark.parametrize("parsed", [False, True])
def test_generic_duplicate_criterion_ids_are_rejected(parsed: bool) -> None:
    criterion = {"id": "same"}
    if parsed:
        criterion = models.DecisionChoice.model_validate(criterion)
    with pytest.raises(ValidationError, match="criterion IDs must be unique"):
        models.DecisionChoiceQuestion.model_validate({
            **GENERIC_REQUEST["questions"][0],
            "criteria": (criterion, criterion),
        })


@pytest.mark.parametrize(
    "fields",
    [
        {"state": []},
        {"state": [{"type": "image", "text": "image"}]},
        {"state": [{"type": "text", "text": ""}]},
        {"questions": []},
        {"metadata": None},
        {"timeout_ms": None},
        {"timeout_ms": -1},
        {"input": "old input"},
    ],
)
def test_invalid_generic_requests_are_rejected(fields: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        models.DecisionRequestParams.model_validate({**GENERIC_REQUEST, **fields})


@pytest.mark.parametrize("probability", [-0.01, 1.01, float("nan"), float("inf"), "0.5", None])
def test_generic_probability_and_confidence_bounds(probability: object) -> None:
    for answer in [
        {"question_id": "match", "type": "boolean", "probability": probability},
        {"question_id": "target", "type": "choice", "choice": "1", "confidence": probability},
        {
            "question_id": "target",
            "type": "choice",
            "choice": "1",
            "probabilities": [{"id": "1", "probability": probability}],
        },
    ]:
        with pytest.raises(ValidationError):
            models.DecisionRequestResult.model_validate({"answers": [answer]})


@pytest.mark.parametrize("probability", [0, 1])
def test_generic_probability_bounds_are_inclusive(probability: int) -> None:
    wire = {"answers": [{"question_id": "match", "type": "boolean", "probability": probability}]}
    parsed = models.DecisionRequestResult.model_validate(wire)
    assert parsed.model_dump(mode="json", exclude_unset=True) == wire


@pytest.mark.parametrize("field", ["usage", "diagnostics"])
def test_generic_result_rejects_null_metadata(field: str) -> None:
    with pytest.raises(ValidationError):
        models.DecisionRequestResult.model_validate({
            **FIXTURE["request"]["results"][0],
            field: None,
        })


def test_generic_optional_answer_fields_can_be_omitted_but_not_null() -> None:
    answer = {"question_id": "target", "type": "choice", "choice": "1"}
    parsed = models.DecisionChoiceAnswer.model_validate(answer)
    assert parsed.model_dump(mode="json", exclude_unset=True) == answer
    for field in ["probabilities", "confidence"]:
        with pytest.raises(ValidationError):
            models.DecisionChoiceAnswer.model_validate({**answer, field: None})


@pytest.mark.parametrize(
    "fields",
    [
        {},
        {"supports": []},
        {"supports": ["score"]},
        {"supports": ["choice"], "limits": None},
        {"supports": ["choice"], "limits": {"max_choices": None}},
        {"supports": ["choice"], "limits": {"max_questions": None}},
        {"supports": ["choice"], "limits": {"max_choices": 0}},
        {"supports": ["choice"], "limits": {"max_questions": 1.5}},
    ],
)
def test_invalid_decision_capability_references_are_rejected(fields: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        models.ClientDecisionModelReference.model_validate({"source": "client", **fields})


def test_decision_capability_reference_round_trips_limits() -> None:
    wire = {
        "source": "client",
        "supports": ["boolean", "choice"],
        "limits": {"max_choices": 255, "max_questions": 400},
    }
    parsed = models.ClientDecisionModelReference.model_validate(wire)
    assert parsed.model_dump(mode="json", exclude_unset=True) == wire
