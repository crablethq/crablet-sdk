"""What the sync client does differently from the async one."""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Iterable, Iterator
from types import TracebackType
from typing import BinaryIO, TypeVar

import httpx

CHUNK = 1024 * 1024
GRACE = 10.0

FileData = str | bytes | BinaryIO | Iterable[bytes]
T = TypeVar("T")

HttpClient = httpx.Client
sleep = time.sleep


def stream_body(data: BinaryIO | Iterable[bytes]) -> Iterator[bytes]:
    if hasattr(data, "read"):
        while chunk := data.read(CHUNK):
            yield chunk
    else:
        yield from data


def finish(work: T, undo: Callable[[T], None]) -> T:
    """Only a task can be cancelled halfway, so ``work`` is done already."""
    return work


class After:
    """Runs ``callback`` when the block takes longer than ``seconds``."""

    def __init__(self, seconds: float | None, callback: Callable[[], None]) -> None:
        self._callback = callback
        self._timer: threading.Timer | None = None
        if seconds is not None:
            self._timer = threading.Timer(seconds, self._run)
            self._timer.daemon = True
        self._fired_at: float | None = None

    def overdue(self) -> bool:
        """Whether the callback should have ended the block by now."""
        return self._fired_at is not None and time.monotonic() > self._fired_at + GRACE

    @property
    def fired(self) -> bool:
        return self._fired_at is not None

    def _run(self) -> None:
        self._fired_at = time.monotonic()
        self._callback()

    def __enter__(self) -> After:
        if self._timer:
            self._timer.start()
        return self

    def __exit__(
        self,
        kind: type[BaseException] | None,
        error: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        if self._timer:
            self._timer.cancel()
