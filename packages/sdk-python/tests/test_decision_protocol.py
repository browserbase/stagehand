import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from stagehand._generated import models
from stagehand._generated.protocol_version import STAGEHAND_PROTOCOL_VERSION

FIXTURE = json.loads(
    (Path(__file__).parents[2] / "protocol/tests/fixtures/decision-wire.json").read_text()
)


@pytest.mark.parametrize("case", FIXTURE["criteriaSets"], ids=lambda case: case["name"])
def test_request_round_trips_criteria_without_changing_evidence_or_ids(
    case: dict[str, object],
) -> None:
    wire = {
        **FIXTURE["params"],
        "questions": {
            "target": {
                **FIXTURE["params"]["questions"]["Target_ID-1"],
                "criteria": case["criteria"],
            }
        },
    }
    params = models.DecisionRequestParams.model_validate(wire)
    assert params.model_dump(mode="json", exclude_unset=True) == wire


@pytest.mark.parametrize("params", FIXTURE["cancellations"])
def test_cancellation_preserves_request_ids(params: dict[str, object]) -> None:
    parsed = models.DecisionCancelParams.model_validate(params)
    assert parsed.model_dump(mode="json", exclude_unset=True) == params


def test_request_has_no_provider_choice_cap_or_required_timeout() -> None:
    params = {
        key: value for key, value in FIXTURE["params"].items() if key != "remaining_timeout_ms"
    }
    params["questions"] = {
        "target": {
            **FIXTURE["params"]["questions"]["Target_ID-1"],
            "criteria": {str(i): "Save" for i in range(300)},
        }
    }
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
        params.remaining_timeout_ms = None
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


@pytest.mark.parametrize("wire", FIXTURE["modelConfigs"]["valid"], ids=str)
def test_decision_model_config_round_trips_alone_and_at_initialization(
    wire: dict[str, object],
) -> None:
    config = models.DecisionModelConfig.model_validate(wire)
    assert config.model_dump(mode="json", exclude_unset=True) == wire
    params = models.StagehandInitParams.model_validate({
        "protocol_version": STAGEHAND_PROTOCOL_VERSION,
        "client_info": {"name": "test", "version": "1"},
        "decision_model": wire,
    })
    assert isinstance(params.decision_model, models.DecisionModelConfig)
    assert params.model_dump(mode="json", exclude_unset=True)["decision_model"] == wire


@pytest.mark.parametrize("wire", FIXTURE["modelConfigs"]["invalid"], ids=str)
def test_decision_model_config_rejects_invalid_values(wire: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        models.DecisionModelConfig.model_validate(wire)
    with pytest.raises(ValidationError):
        models.StagehandInitParams.model_validate({
            "protocol_version": STAGEHAND_PROTOCOL_VERSION,
            "client_info": {"name": "test", "version": "1"},
            "decision_model": wire,
        })


GENERIC_REQUEST = FIXTURE["params"]


def test_generic_request_preserves_evidence_and_ids() -> None:
    parsed = models.DecisionRequestParams.model_validate(GENERIC_REQUEST)
    assert parsed.model_dump(mode="json", exclude_unset=True) == GENERIC_REQUEST


@pytest.mark.parametrize("result", FIXTURE["results"])
def test_generic_answers_preserve_ids_usage_and_diagnostics(result: dict[str, object]) -> None:
    parsed = models.DecisionRequestResult.model_validate(result)
    assert parsed.model_dump(mode="json", exclude_unset=True) == result


@pytest.mark.parametrize(
    "fields",
    [
        {"state": []},
        {"state": [{"type": "image", "text": "image"}]},
        {"state": [{"type": "text", "text": ""}]},
        {"questions": {}},
        {"metadata": None},
        {"remaining_timeout_ms": None},
        {"remaining_timeout_ms": -1},
        {"input": "old input"},
    ],
)
def test_invalid_generic_requests_are_rejected(fields: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        models.DecisionRequestParams.model_validate({**GENERIC_REQUEST, **fields})


@pytest.mark.parametrize("probability", [-0.01, 1.01, float("nan"), float("inf"), "0.5", None])
def test_generic_probability_and_confidence_bounds(probability: object) -> None:
    for answer in [
        {"type": "boolean", "probability": probability},
        {"type": "choice", "choice": "1", "confidence": probability},
        {"type": "choice", "choice": "1", "probabilities": {"1": probability}},
    ]:
        with pytest.raises(ValidationError):
            models.DecisionRequestResult.model_validate({"answers": {"target": answer}})


@pytest.mark.parametrize("probability", [0, 1])
def test_generic_probability_bounds_are_inclusive(probability: int) -> None:
    wire = {"answers": {"match": {"type": "boolean", "probability": probability}}}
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
    answer = {"type": "choice", "choice": "1"}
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


def test_probability_structure_is_validated_separately_from_the_request() -> None:
    answer = {
        "type": "choice",
        "choice": "7",
        "probabilities": {"7": 0.2, "12": 0.3},
    }
    assert (
        models.DecisionChoiceAnswer.model_validate(answer).model_dump(exclude_unset=True) == answer
    )


@pytest.mark.parametrize("criteria", [{}, {"": None}, {"one": ""}, {"one": 42}, [{"id": "one"}]])
def test_invalid_criteria_maps(criteria: object) -> None:
    with pytest.raises(ValidationError):
        models.DecisionChoiceQuestion.model_validate({
            "type": "choice",
            "instructions": "Pick",
            "criteria": criteria,
        })


def test_criteria_values_are_plain_strings_or_none() -> None:
    question = models.DecisionChoiceQuestion(
        type="choice", instructions="Pick", criteria={"firstName": None, "Billing_Save": "Save"}
    )
    assert question.criteria == {"firstName": None, "Billing_Save": "Save"}
    assert question.model_dump(exclude_unset=True)["criteria"] == question.criteria


@pytest.mark.parametrize("field", ["questions", "answers"])
@pytest.mark.parametrize("value", [{}, [], {"": {"type": "refusal"}}])
def test_invalid_decision_maps(field: str, value: object) -> None:
    model = models.DecisionRequestParams if field == "questions" else models.DecisionRequestResult
    fixture = GENERIC_REQUEST if field == "questions" else FIXTURE["results"][0]
    with pytest.raises(ValidationError):
        model.model_validate({**fixture, field: value})
