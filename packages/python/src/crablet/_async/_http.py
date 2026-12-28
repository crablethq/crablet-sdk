from __future__ import annotations

import os
import random
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from typing import Any

import httpx

from .._errors import ApiError, ConnectionError, CrabletError
from .._io_async import FileData, HttpClient, sleep, stream_body
from .._version import VERSION

RETRY_STATUS = {408, 429, 500, 502, 503, 504}
MAX_RETRY_DELAY = 10.0
#: The API sends something every 15 seconds on a stream, so this much silence
#: is a dead connection.
SILENCE = 45.0


class AsyncHttp:
    """Sends requests to the API: authentication, errors and retries."""

    def __init__(
        self,
        *,
        api_key: str | None,
        base_url: str | None,
        max_retries: int,
        user_agent: str | None,
        headers: Mapping[str, str] | None,
        http_client: HttpClient | None,
    ) -> None:
        api_key = api_key or os.environ.get("CRABLET_API_KEY")
        if not api_key:
            raise CrabletError(
                "No API key. Pass api_key, or set CRABLET_API_KEY. Create one at https://crablet.dev/dashboard/api-keys"
            )
        base_url = base_url or os.environ.get("CRABLET_API_URL") or "https://api.crablet.dev"
        self._base_url = base_url.rstrip("/")
        self.max_retries = max_retries
        agent = f"crablet-sdk-python/{VERSION}"
        self._headers = {
            **(headers or {}),
            "Authorization": f"Bearer {api_key}",
            "User-Agent": f"{user_agent} {agent}" if user_agent else agent,
        }
        self._owns_client = http_client is None
        # Creating, pausing and saving can take minutes, so only connecting has
        # a limit.
        self._client = http_client or HttpClient(timeout=httpx.Timeout(None, connect=10))

    async def close(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    def web_socket(self, path: str) -> tuple[str, dict[str, str]]:
        """A path's address, and the headers that sign it."""
        return f"ws{self._base_url.removeprefix('http')}/v1{path}", self._headers

    @asynccontextmanager
    async def stream(
        self,
        method: str,
        path: str,
        *,
        query: Mapping[str, Any] | None = None,
        json: Mapping[str, Any] | None = None,
        data: FileData | None = None,
        headers: Mapping[str, str] | None = None,
        repeatable: bool | None = None,
        read_timeout: float | None = None,
    ) -> AsyncIterator[httpx.Response]:
        """Gives a successful response whose body wasn't read yet, or raises."""
        if repeatable is None:
            repeatable = method != "POST"
        body: Any = data.encode() if isinstance(data, str) else data
        if data is not None and not isinstance(body, bytes):
            # It can't be read twice.
            repeatable = False
            body = stream_body(body)

        attempt = 0
        while True:
            can_retry = repeatable and attempt < self.max_retries
            delay = min(0.5 * 2**attempt, MAX_RETRY_DELAY) * random.uniform(0.5, 1)
            request = self._client.build_request(
                method,
                f"{self._base_url}/v1{path}",
                params={k: v for k, v in (query or {}).items() if v is not None},
                json=None if json is None else {k: v for k, v in json.items() if v is not None},
                content=body,
                headers={**self._headers, **(headers or {})},
            )
            if read_timeout is not None:
                request.extensions["timeout"] = {
                    **request.extensions["timeout"],
                    "read": read_timeout,
                }
            try:
                response = await self._client.send(request, stream=True)
                if not response.is_success:
                    await response.aread()
            except httpx.TransportError as error:
                if not can_retry:
                    raise ConnectionError(f"Could not reach the Crablet API: {error}") from error
            else:
                if response.is_success:
                    try:
                        yield response
                    finally:
                        await response.aclose()
                    return
                failure = _api_error(response)
                # A limit of the workspace doesn't go away by asking again.
                is_limit = response.status_code == 429 and failure.code is not None
                if not can_retry or is_limit or response.status_code not in RETRY_STATUS:
                    raise failure
                delay = _retry_after(response) or delay
            await sleep(delay)
            attempt += 1

    async def json(self, method: str, path: str, **options: Any) -> Any:
        async with self.stream(method, path, **options) as response:
            try:
                await response.aread()
            except httpx.TransportError as error:
                raise ConnectionError("The API's answer was cut off") from error
            return response.json() if response.content else None


def _retry_after(response: httpx.Response) -> float | None:
    try:
        return min(float(response.headers["Retry-After"]), MAX_RETRY_DELAY)
    except (KeyError, ValueError):
        return None


def _api_error(response: httpx.Response) -> ApiError:
    try:
        error = response.json()["error"]
        return ApiError(response.status_code, str(error["code"]), str(error["message"]))
    except (ValueError, KeyError, TypeError):
        # Not the API's own answer.
        return ApiError(
            response.status_code,
            None,
            f"The Crablet API answered {response.status_code} {response.reason_phrase}".strip(),
        )
