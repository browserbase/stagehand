from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Protocol

from ._generated.models import BrowserbaseRegion, BrowserbaseSessionCreateParams
from ._generated.protocol_version import STAGEHAND_PROTOCOL_VERSION
from ._sdk_identity import STAGEHAND_SDK_CLIENT_INFO, STAGEHAND_SESSION_METADATA
from .extension_assets import _extension_fingerprint, build_extension_archive

if TYPE_CHECKING:
    from browserbase import AsyncBrowserbase

DEFAULT_BROWSERBASE_URL = "https://api.browserbase.com"

_LOGGER = logging.getLogger(__name__)

_BUILT_IN_EXTENSION_UNAVAILABLE_CODE = "stagehand_unavailable"

_BUILT_IN_EXTENSION_FALLBACK_WARNING = (
    "Browserbase's built-in Stagehand extension is not available for this project or region; "
    "uploading the bundled extension instead."
)

_BUILT_IN_EXTENSION_HINT = (
    "Browserbase's built-in Stagehand extension is not available for this project or region yet, "
    "and Stagehand did not upload its bundled one because an `extension_id` was passed. "
    "Remove `stagehand=True` or the `extension_id`."
)


class BrowserbaseSessionError(RuntimeError):
    pass


def _is_built_in_extension_unavailable(error: Exception) -> bool:
    from browserbase import APIStatusError

    if not isinstance(error, APIStatusError) or error.status_code != 400:
        return False
    if not isinstance(error.body, dict):
        return False
    code: object = error.body.get("code")
    return code == _BUILT_IN_EXTENSION_UNAVAILABLE_CODE


def _session_create_kwargs(
    options: BrowserbaseSessionCreateParams,
    *,
    user_metadata: Mapping[str, Any],
    extension_id: str | None,
    stagehand: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    values: dict[str, Any] = options.model_dump(
        by_alias=False,
        exclude_none=True,
        exclude={"extension_id", "stagehand", "user_metadata", "timeout"},
    )
    browser_settings = values.get("browser_settings")
    if isinstance(browser_settings, dict):
        fingerprint = browser_settings.get("fingerprint")
        if isinstance(fingerprint, dict):
            fingerprint_key_mapping = {
                "http_version": "httpVersion",
                "operating_systems": "operatingSystems",
            }
            for source_key, target_key in fingerprint_key_mapping.items():
                if source_key in fingerprint:
                    fingerprint[target_key] = fingerprint.pop(source_key)

            screen = fingerprint.get("screen")
            if isinstance(screen, dict):
                screen_key_mapping = {
                    "max_height": "maxHeight",
                    "max_width": "maxWidth",
                    "min_height": "minHeight",
                    "min_width": "minWidth",
                }
                for source_key, target_key in screen_key_mapping.items():
                    if source_key in screen:
                        screen[target_key] = screen.pop(source_key)

    kwargs: dict[str, Any] = {**values, "user_metadata": dict(user_metadata)}
    if extension_id is not None:
        kwargs["extension_id"] = extension_id
    if options.timeout is not None:
        kwargs["api_timeout"] = options.timeout
    if stagehand is not None:
        # The browserbase package has no `stagehand` argument yet; pass it directly once it does.
        kwargs.setdefault("extra_body", {})["stagehand"] = dict(stagehand)
    return kwargs


def _stagehand_session_params() -> dict[str, Any]:
    params: dict[str, Any] = {
        "protocolVersion": STAGEHAND_PROTOCOL_VERSION,
        "clientInfo": STAGEHAND_SDK_CLIENT_INFO.model_dump(),
    }
    try:
        params["extensionFingerprint"] = _extension_fingerprint()
    except (OSError, ValueError) as error:
        _LOGGER.debug("Sending the built-in extension request without a fingerprint: %s", error)
    return params


class _BrowserbaseAPI(Protocol):
    async def upload_extension(self, archive: bytes) -> str: ...

    async def delete_extension(self, extension_id: str) -> None: ...

    async def create_session(
        self,
        options: BrowserbaseSessionCreateParams,
        *,
        user_metadata: Mapping[str, Any],
        extension_id: str | None,
        stagehand: Mapping[str, Any] | None,
    ) -> tuple[str, str]: ...

    async def retrieve_session(
        self,
        session_id: str,
    ) -> tuple[str, str | None, BrowserbaseRegion | None]: ...

    async def release_session(self, session_id: str) -> None: ...


class _OfficialBrowserbaseAPI:
    def __init__(
        self,
        api_key: str,
        base_url: str,
        client_options: Mapping[str, Any] | None = None,
    ) -> None:
        self._api_key = api_key
        self._base_url = base_url
        self._client_options = dict(client_options or {})

    @asynccontextmanager
    async def _client(self) -> AsyncIterator[AsyncBrowserbase]:
        from browserbase import AsyncBrowserbase

        client = AsyncBrowserbase(
            **self._client_options,
            api_key=self._api_key,
            base_url=self._base_url,
        )
        if self._client_options.get("http_client") is not None:
            # Closing AsyncBrowserbase closes its HTTP client, which the caller owns.
            yield client
            return
        async with client:
            yield client

    async def upload_extension(self, archive: bytes) -> str:
        async with self._client() as client:
            extension = await client.extensions.create(file=("stagehand-extension.zip", archive))
        return extension.id

    async def delete_extension(self, extension_id: str) -> None:
        from browserbase import omit

        async with self._client() as client:
            await client.extensions.delete(extension_id, extra_headers={"Content-Type": omit})

    async def create_session(
        self,
        options: BrowserbaseSessionCreateParams,
        *,
        user_metadata: Mapping[str, Any],
        extension_id: str | None,
        stagehand: Mapping[str, Any] | None,
    ) -> tuple[str, str]:
        kwargs = _session_create_kwargs(
            options,
            user_metadata=user_metadata,
            extension_id=extension_id,
            stagehand=stagehand,
        )
        async with self._client() as client:
            session = await client.sessions.create(**kwargs)
        return session.id, session.connect_url

    async def retrieve_session(
        self,
        session_id: str,
    ) -> tuple[str, str | None, BrowserbaseRegion | None]:
        async with self._client() as client:
            session = await client.sessions.retrieve(session_id)
        return (
            session.id,
            session.connect_url,
            (BrowserbaseRegion(session.region) if session.region is not None else None),
        )

    async def release_session(self, session_id: str) -> None:
        async with self._client() as client:
            await client.sessions.update(session_id, status="REQUEST_RELEASE")


@dataclass(frozen=True)
class _BrowserbaseSessionConnection:
    session_id: str
    cdp_url: str
    region: BrowserbaseRegion | None = None
    _close_callback: Callable[[], Awaitable[None]] | None = field(default=None, repr=False)

    async def close(self) -> None:
        if self._close_callback is not None:
            await self._close_callback()


@dataclass
class _OwnedBrowserbaseSession:
    session_id: str
    cdp_url: str
    _api: _BrowserbaseAPI = field(repr=False)
    _extension_id: str | None = field(repr=False)
    _session_released: bool = field(default=False, init=False, repr=False)
    _extension_deleted: bool = field(default=False, init=False, repr=False)
    _close_lock: asyncio.Lock = field(default_factory=asyncio.Lock, init=False, repr=False)

    async def close(self) -> None:
        async with self._close_lock:
            release_error: Exception | None = None
            if not self._session_released:
                try:
                    await self._api.release_session(self.session_id)
                except Exception as error:
                    release_error = error
                else:
                    self._session_released = True

            extension_error: Exception | None = None
            if self._extension_id is not None and not self._extension_deleted:
                try:
                    await self._api.delete_extension(self._extension_id)
                except Exception as error:
                    extension_error = error
                else:
                    self._extension_deleted = True

            if release_error is not None:
                raise release_error
            if extension_error is not None:
                raise extension_error


class _BrowserbaseSessionClient:
    def __init__(self, api: _BrowserbaseAPI) -> None:
        self._api = api

    async def create_session(
        self,
        options: BrowserbaseSessionCreateParams,
    ) -> _OwnedBrowserbaseSession:
        caller_extension_id = options.extension_id
        if caller_extension_id is None and options.browser_settings is not None:
            caller_extension_id = options.browser_settings.extension_id

        owned_extension_id: str | None = None
        if caller_extension_id is None and not options.stagehand:
            archive = await asyncio.to_thread(build_extension_archive)
            try:
                uploaded_extension_id = await self._api.upload_extension(archive)
            except Exception as error:
                raise RuntimeError(
                    "Failed to upload the Stagehand extension to Browserbase"
                ) from error
            owned_extension_id = uploaded_extension_id.strip()
            if not owned_extension_id:
                raise RuntimeError("Browserbase extension upload returned an empty extension ID")

        extension_id = owned_extension_id or options.extension_id
        user_metadata = {
            **(options.user_metadata or {}),
            **STAGEHAND_SESSION_METADATA,
        }
        stagehand = (
            await asyncio.to_thread(_stagehand_session_params) if options.stagehand else None
        )
        try:
            raw_session_id, raw_cdp_url = await self._api.create_session(
                options,
                user_metadata=user_metadata,
                extension_id=extension_id,
                stagehand=stagehand,
            )
        except BaseException as error:
            await self._delete_extension_best_effort(owned_extension_id)
            if not isinstance(error, Exception):
                raise
            unavailable = options.stagehand and _is_built_in_extension_unavailable(error)
            if unavailable and caller_extension_id is None:
                _LOGGER.warning(_BUILT_IN_EXTENSION_FALLBACK_WARNING)
                return await self.create_session(options.model_copy(update={"stagehand": False}))
            message = "Failed to create a Browserbase session"
            if unavailable:
                message += f". {_BUILT_IN_EXTENSION_HINT}"
            raise BrowserbaseSessionError(message) from None

        session_id = raw_session_id.strip()
        cdp_url = raw_cdp_url.strip()
        if not session_id or not cdp_url:
            await self._cleanup_invalid_session(session_id, owned_extension_id)
            if not session_id:
                raise BrowserbaseSessionError(
                    "Browserbase session creation returned an empty session ID"
                )
            raise BrowserbaseSessionError(
                "Browserbase session creation returned an empty connection URL"
            )

        return _OwnedBrowserbaseSession(
            session_id=session_id,
            cdp_url=cdp_url,
            _api=self._api,
            _extension_id=owned_extension_id,
        )

    async def connect_session(self, session_id: str) -> _BrowserbaseSessionConnection:
        normalized_session_id = session_id.strip()
        if not normalized_session_id:
            raise BrowserbaseSessionError("A Browserbase session ID is required")
        try:
            retrieved_id, connect_url, region = await self._api.retrieve_session(
                normalized_session_id
            )
        except Exception:
            raise BrowserbaseSessionError("Failed to retrieve the Browserbase session") from None
        cdp_url = connect_url.strip() if connect_url is not None else ""
        if not cdp_url:
            raise BrowserbaseSessionError("Browserbase session is not available for connection")
        released = False
        close_lock = asyncio.Lock()

        async def close() -> None:
            nonlocal released
            async with close_lock:
                if released:
                    return
                await self._api.release_session(retrieved_id.strip() or normalized_session_id)
                released = True

        return _BrowserbaseSessionConnection(
            session_id=retrieved_id.strip() or normalized_session_id,
            cdp_url=cdp_url,
            region=region,
            _close_callback=close,
        )

    async def _delete_extension_best_effort(self, extension_id: str | None) -> None:
        if extension_id is None:
            return
        try:
            await self._api.delete_extension(extension_id)
        except Exception:
            pass

    async def _cleanup_invalid_session(
        self,
        session_id: str,
        extension_id: str | None,
    ) -> None:
        if session_id:
            try:
                await self._api.release_session(session_id)
            except Exception:
                pass
        await self._delete_extension_best_effort(extension_id)


def _create_browserbase_session_client(
    api_key: str,
    base_url: str,
    client_options: Mapping[str, Any] | None = None,
) -> _BrowserbaseSessionClient:
    return _BrowserbaseSessionClient(_OfficialBrowserbaseAPI(api_key, base_url, client_options))
