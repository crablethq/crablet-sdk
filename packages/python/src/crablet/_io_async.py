"""What the async client does differently from the sync one."""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable, Coroutine, Iterable
from types import TracebackType
from typing import Any, BinaryIO, TypeVar

import httpx

CHUNK = 1024 * 1024
GRACE = 10.0

FileData = str | bytes | BinaryIO | Iterable[bytes] | AsyncIterable[bytes]
T = TypeVar("T")

HttpClient = httpx.AsyncClient
sleep = asyncio.sleep


async def stream_body(
    data: BinaryIO | Iterable[bytes] | AsyncIterable[bytes],
) -> AsyncIterator[bytes]:
    if isinstance(data, AsyncIterable):
        async for chunk in data:
            yield chunk
    elif hasattr(data, "read"):
        while chunk := await asyncio.to_thread(data.read, CHUNK):
            yield chunk
    else:
        for chunk in data:
            yield chunk


async def finish(work: Coroutine[Any, Any, T], undo: Callable[[T], Awaitable[None]]) -> T:
    """Gives the result of ``work``, which a cancellation doesn't stop: its
    result is undone instead."""
    task = asyncio.ensure_future(work)
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await asyncio.wait([task])
        if not task.cancelled() and not task.exception():
            await undo(task.result())
        raise


class After:
    """Runs ``callback`` when the block takes longer than ``seconds``."""

    def __init__(self, seconds: float | None, callback: Callable[[], Awaitable[None]]) -> None:
        self._seconds = seconds
        self._callback = callback
        self._task: asyncio.Task[None] | None = None
        self._fired_at: float | None = None

    def overdue(self) -> bool:
        """Whether the callback should have ended the block by now."""
        return self._fired_at is not None and time.monotonic() > self._fired_at + GRACE

    @property
    def fired(self) -> bool:
        return self._fired_at is not None

    async def _run(self, seconds: float) -> None:
        await asyncio.sleep(seconds)
        self._fired_at = time.monotonic()
        await self._callback()

    async def __aenter__(self) -> After:
        if self._seconds is not None:
            self._task = asyncio.create_task(self._run(self._seconds))
        return self

    async def __aexit__(
        self,
        kind: type[BaseException] | None,
        error: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        if self._task:
            self._task.cancel()
            await asyncio.wait([self._task])
