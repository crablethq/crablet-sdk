from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from urllib.parse import quote

import httpx

from .._errors import ConnectionError
from .._io_async import FileData
from .._types import WrittenFile, parse
from ._http import AsyncHttp


class AsyncFiles:
    """The files of one sandbox. Paths are absolute, such as ``/workspace/app.py``."""

    def __init__(self, http: AsyncHttp, sandbox_id: str) -> None:
        """Use ``sandbox.files``."""
        self._http = http
        self._path = f"/sandboxes/{quote(sandbox_id, safe='')}/files"

    async def write(self, path: str, data: FileData) -> WrittenFile:
        """Writes a file, creating its folder. At most 100 MB. The file changes
        only once everything arrived.

        An open file (in binary mode) or an iterable of bytes is sent as it
        comes, without holding it in memory, so it can't be sent again if the
        connection breaks.
        """
        return parse(
            WrittenFile,
            await self._http.json(
                "PUT",
                self._path,
                query={"path": path},
                data=data,
                headers={"Content-Type": "application/octet-stream"},
            ),
        )

    async def read(self, path: str) -> bytes:
        """The file's bytes."""
        async with self.stream(path) as chunks:
            return b"".join([chunk async for chunk in chunks])

    async def read_text(self, path: str) -> str:
        """The file as UTF-8 text."""
        return (await self.read(path)).decode()

    @asynccontextmanager
    async def stream(self, path: str) -> AsyncIterator[AsyncIterator[bytes]]:
        """The file as it arrives, for one that is too big for memory."""
        async with self._http.stream("GET", self._path, query={"path": path}) as response:
            try:
                yield response.aiter_bytes()
            except httpx.TransportError as error:
                raise ConnectionError("The download was cut off") from error
