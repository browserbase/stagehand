import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from stagehand._generated import models

FIXTURE = json.loads(
    (Path(__file__).parents[2] / "protocol/tests/fixtures/decision-wire.json").read_text()
)


@pytest.mark.parametrize("case", FIXTURE["criteriaSets"], ids=lambda case: case["name"])
def test_request_round_trips_criteria_without_changing_evidence_or_ids(
    case: dict[str, object],
) -> None:
    wire = {
        **FIXTURE["params"],
        "questions": [{**FIXTURE["params"]["questions"][0], "criteria": case["criteria"]}],
    }
    params = models.DecisionRequestParams.model_validate(wire)
    assert params.model_dump(mode="json", exclude_unset=True) == wire


@pytest.mark.parametrize("params", FIXTURE["cancellations"])
def test_cancellation_preserves_request_ids(params: dict[str, object]) -> None:
    parsed = models.DecisionCancelParams.model_validate(params)
    assert parsed.model_dump(mode="json", exclude_unset=True) == params


def test_request_has_no_provider_choice_cap_or_required_timeout() -> None:
    params = {key: value for key, value in FIXTURE["params"].items() if key != "timeout_ms"}
    params["questions"] = [
        {
            **FIXTURE["params"]["questions"][0],
            "criteria": [{"id": str(i), "description": "Save"} for i in range(300)],
        }
    ]
    result = models.DecisionRequestParams.model_validate(params)
    assert result.model_dump(exclude_unset=True) == params


@pytest.mark.parametrize(
    "fields",
    [
        {"usage": {"input_tokens": -1}},
        {"usage": {"output_tokens": 1.5}},
        {"usage": {"input_tokens": None}},
        {"status": "answered", "id": "Billing_Save-1"},
    ],
)
def test_invalid_result_fields_are_rejected(fields: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        models.DecisionRequestResult.model_validate({**FIXTURE["results"][0], **fields})


def test_assignment_cannot_introduce_null_options() -> None:
    params = models.DecisionRequestParams.model_validate(FIXTURE["params"])
    with pytest.raises(ValidationError):
        params.timeout_ms = None
    result = models.DecisionRequestResult.model_validate(FIXTURE["results"][2])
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


@pytest.mark.parametrize(
    "fields",
    [
        {"id": ""},
        {"description": ""},
        {"description": None},
        {"description": 42},
    ],
)
def test_invalid_choice_fields_are_rejected(fields: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        models.DecisionCriterion.model_validate({"id": "route", **fields})


def test_choice_constructor_omits_absent_description() -> None:
    choice = models.DecisionCriterion(id="route")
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


GENERIC_REQUEST = FIXTURE["params"]


def test_generic_request_preserves_evidence_and_ids() -> None:
    parsed = models.DecisionRequestParams.model_validate(GENERIC_REQUEST)
    assert parsed.model_dump(mode="json", exclude_unset=True) == GENERIC_REQUEST


@pytest.mark.parametrize("result", FIXTURE["results"])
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
        criterion = models.DecisionCriterion.model_validate(criterion)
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
            **FIXTURE["results"][0],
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


@pytest.mark.parametrize(
    "metadata", [{"source": "waitForReady"}, {"source": "getByPrompt", "operation": "upload"}]
)
def test_metadata_operation_is_optional(metadata: dict[str, object]) -> None:
    parsed = models.DecisionRequestMetadata.model_validate(metadata)
    assert parsed.model_dump(exclude_unset=True) == metadata
    request = models.DecisionRequestParams.model_validate({**GENERIC_REQUEST, "metadata": metadata})
    assert request.metadata is not None
    assert request.metadata.model_dump(exclude_unset=True) == metadata


@pytest.mark.parametrize(
    "metadata", [{}, {"source": "test", "operation": ""}, {"source": "test", "operation": None}]
)
def test_invalid_metadata_is_rejected(metadata: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        models.DecisionRequestMetadata.model_validate(metadata)


def test_metadata_assignment_rejects_null_operation() -> None:
    metadata = models.DecisionRequestMetadata(source="waitForReady")
    with pytest.raises(ValidationError):
        metadata.operation = None


@pytest.mark.parametrize("probability", [0.2, 0.8])
@pytest.mark.parametrize("parsed", [False, True])
def test_probability_ids_must_be_unique_within_an_answer(probability: float, parsed: bool) -> None:
    scores = [{"id": "7", "probability": 0.2}, {"id": "7", "probability": probability}]
    if parsed:
        scores = [models.DecisionChoiceProbability.model_validate(score) for score in scores]
    with pytest.raises(ValidationError, match="probability IDs must be unique"):
        models.DecisionChoiceAnswer.model_validate({
            "question_id": "target",
            "type": "choice",
            "choice": "7",
            "probabilities": scores,
        })


def test_partial_probabilities_do_not_need_to_sum_to_one() -> None:
    answer = {
        "question_id": "target",
        "type": "choice",
        "choice": "7",
        "probabilities": [
            {"id": "7", "probability": 0.2},
            {"id": "12", "probability": 0.3},
        ],
    }
    assert (
        models.DecisionChoiceAnswer.model_validate(answer).model_dump(exclude_unset=True) == answer
    )
