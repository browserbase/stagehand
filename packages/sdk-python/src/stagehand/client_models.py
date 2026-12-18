from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Annotated, Any, Generic, Literal, TypeVar
from urllib.parse import urlparse

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ._generated import models as _models
from ._generated.input_types import DecisionQuestionType
from ._generated.models import (
    LLMMessageGenerateParams,
    LLMMessageGenerateResult,
    LLMStructuredGenerateParams,
    LLMStructuredGenerateResult,
    ModelConfig,
    StagehandLog,
    StagehandResultMetadata,
    TelemetryConfig,
)
from ._validation import (
    DecisionOptionsValidation,
    WireHeaders,
    WireModel,
    WireUrl,
    WireWebSocketUrl,
)
from .browserbase_session import DEFAULT_BROWSERBASE_URL
from .cache_store import CacheStore
from .client_types import Cache as CacheInput
from .decision import DecisionCallback

ExtractData = TypeVar("ExtractData", bound=BaseModel)


class DefaultExtract(BaseModel):
    model_config = ConfigDict(extra="forbid")

    extraction: str


class ExtractResult(WireModel, Generic[ExtractData]):
    model_config = ConfigDict(extra="forbid")

    data: ExtractData
    metadata: StagehandResultMetadata


class _ExtractWireResult(WireModel):
    model_config = ConfigDict(extra="forbid")

    data: Any
    metadata: StagehandResultMetadata


class LocalProxyConfig(WireModel):
    model_config = ConfigDict(extra="forbid")

    server: str
    bypass: str | None = None
    username: str | None = None
    password: str | None = None


class CacheOptions(WireModel):
    model_config = ConfigDict(extra="forbid")

    threshold: Annotated[int | None, Field(gt=0)] = None


Cache = bool | CacheOptions


def _cache_config(cache: CacheInput) -> bool | dict[str, int]:
    if isinstance(cache, bool):
        return cache
    options = CacheOptions.model_validate(cache)
    return {"threshold": options.threshold} if options.threshold is not None else {}


class LocalViewport(WireModel):
    model_config = ConfigDict(extra="forbid")

    width: int
    height: int


class LocalBrowserLaunchOptions(WireModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    args: list[str] | None = None
    executable_path: str | None = None
    port: Annotated[int | None, Field(ge=1, le=65_535)] = None
    user_data_dir: str | None = None
    preserve_user_data_dir: bool | None = None
    headless: bool | None = None
    devtools: bool | None = None
    chromium_sandbox: bool | None = None
    ignore_default_args: bool | list[str] | None = None
    proxy: LocalProxyConfig | None = None
    locale: str | None = None
    viewport: LocalViewport | None = None
    device_scale_factor: float | None = None
    has_touch: bool | None = None
    ignore_https_errors: bool | None = None
    downloads_path: str | None = None
    accept_downloads: bool | None = None
    keep_alive: bool | None = None


class LocalBrowserConnectOptions(WireModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)

    cdp_url: Annotated[str, Field(min_length=1)]
    extension_id: str | None = None
    """Deprecated and ignored. Omit this field; Stagehand discovers the extension automatically."""
    extension_cdp_url: WireWebSocketUrl | None = None
    """Browser-level CDP WebSocket the extension dials, when it differs from `cdp_url`."""
    headers: WireHeaders | None = None
    """HTTP headers sent with the CDP connection, e.g. a gateway's credentials."""


class BrowserbaseClientOptions(WireModel):
    model_config = ConfigDict(extra="forbid", strict=True, arbitrary_types_allowed=True)

    timeout: Annotated[float | None, Field(ge=0)] = None
    max_retries: Annotated[int | None, Field(ge=0)] = None
    default_headers: dict[str, str] | None = None
    default_query: dict[str, str] | None = None
    http_client: httpx.AsyncClient | None = None


class BrowserbaseConnectOptions(WireModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    api_key: Annotated[str, Field(min_length=1)]
    base_url: Annotated[str, Field(min_length=1)] = DEFAULT_BROWSERBASE_URL
    client_options: BrowserbaseClientOptions | None = None
    session_id: Annotated[str, Field(min_length=1)]
    extension_id: str | None = None
    """Deprecated and ignored. Omit this field; Stagehand discovers the extension automatically."""


class _BrowserbaseSearchOptions(WireModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    api_key: Annotated[str, Field(min_length=1)]
    base_url: Annotated[str, Field(min_length=1)] = DEFAULT_BROWSERBASE_URL
    query: Annotated[str, Field(min_length=1, max_length=200)]
    num_results: Annotated[int | None, Field(ge=1, le=25)] = None


class _BrowserbaseFetchOptions(WireModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    api_key: Annotated[str, Field(min_length=1)]
    base_url: Annotated[str, Field(min_length=1)] = DEFAULT_BROWSERBASE_URL
    url: WireUrl
    allow_insecure_ssl: bool | None = None
    allow_redirects: bool | None = None
    format: Literal["raw", "json", "markdown"] | None = None
    proxies: bool | None = None
    json_schema: dict[str, Any] | None = Field(default=None, alias="schema")

    @model_validator(mode="after")
    def validate_schema_format(self) -> _BrowserbaseFetchOptions:
        if self.json_schema is not None and self.format != "json":
            raise ValueError('schema is only valid when format is "json"')
        if self.format == "json" and self.json_schema is None:
            raise ValueError('schema is required when format is "json"')
        return self


class BrowserbaseSearchResultItem(WireModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    title: str
    url: str
    author: str | None = None
    favicon: str | None = None
    image: str | None = None
    published_date: str | None = None


class BrowserbaseSearchResult(WireModel):
    model_config = ConfigDict(extra="forbid")

    query: str
    request_id: str
    results: list[BrowserbaseSearchResultItem]


class BrowserbaseFetchResult(WireModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    content: str | dict[str, Any]
    content_type: str
    encoding: str
    headers: dict[str, str]
    status_code: int


LLMGenerateInput = LLMStructuredGenerateParams | LLMMessageGenerateParams
LLMGenerateOutput = LLMStructuredGenerateResult | LLMMessageGenerateResult
LLMGenerateCallback = Callable[[LLMGenerateInput], Awaitable[LLMGenerateOutput]]
StagehandOnLog = Callable[[StagehandLog], None | Awaitable[None]]


class ClientDecisionModel(DecisionOptionsValidation):
    model_config = ConfigDict(extra="forbid")

    decide: DecisionCallback
    supports: Annotated[list[DecisionQuestionType], Field(min_length=1)] = Field(
        default_factory=lambda: list[DecisionQuestionType](["choice", "boolean"])
    )
    limits: _models.DecisionModelLimits | None = None


class ClientLLM(WireModel):
    model_config = ConfigDict(extra="forbid")

    generate: LLMGenerateCallback


class StagehandClientLoggingConfig(WireModel):
    model_config = ConfigDict(extra="forbid")

    level: Literal["off", "error", "warn", "info", "debug"] = "info"
    format: Literal["pretty", "json"] = "pretty"
    on_log: StagehandOnLog | None = None


class StagehandClientCreateConfig(WireModel):
    model_config = ConfigDict(extra="forbid", strict=True, arbitrary_types_allowed=True)

    api_key: Annotated[str | None, Field(min_length=1)] = None
    api_url: Annotated[WireUrl | None, Field(min_length=1)] = None
    model: ModelConfig | ClientLLM | None = None
    decision_model: _models.DecisionModelConfig | ClientDecisionModel | None = None
    telemetry: TelemetryConfig | None = None
    system_prompt: str | None = None
    self_heal: bool | None = None
    dom_settle_timeout_ms: Annotated[
        int | None, Field(gt=0, le=9_007_199_254_740_991, strict=True)
    ] = None
    cache: _models.Caching | None = None
    cache_store: CacheStore | None = None
    logging: StagehandClientLoggingConfig = Field(default_factory=StagehandClientLoggingConfig)

    @field_validator("api_url")
    @classmethod
    def validate_api_url(cls, value: str | None) -> str | None:
        if value is not None:
            if urlparse(value).scheme not in {"http", "https"}:
                raise ValueError("Stagehand api_url must use HTTP or HTTPS")
            if "?" in value or "#" in value:
                raise ValueError("Stagehand api_url must not include a query string or fragment")
            if urlparse(value).path.rstrip("/").endswith("/v1"):
                raise ValueError("Stagehand api_url must be a service origin without /v1")
        return value


StagehandClientCreateConfig.model_rebuild(_types_namespace={**vars(_models), **globals()})


def _model_config(
    model: str,
    *,
    api_key: str | None = None,
    headers: dict[str, str] | None = None,
) -> ModelConfig:
    connection: dict[str, object] = {
        name: value
        for name, value in (("api_key", api_key), ("headers", headers))
        if value is not None
    }
    return ModelConfig.model_validate({"model_name": model, **connection})
