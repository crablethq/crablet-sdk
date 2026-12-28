from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from urllib.parse import quote

import httpx

from .._errors import ConnectionError
from .._io_async import FileData
from .._types import DirectoryListing, FileInfo, WrittenFile, parse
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

    async def list(self, path: str) -> DirectoryListing:
        """What is in a directory, hidden files too, sorted by name. Of more than
        10,000 it gives the first ones, and ``truncated`` is true."""
        return parse(
            DirectoryListing,
            await self._http.json("GET", f"{self._path}/list", query={"path": path}),
        )

    async def info(self, path: str) -> FileInfo:
        """What is at a path: its type, size, permissions and when it changed.
        Raises an ``ApiError`` with the code ``not_found`` if there is nothing."""
        return parse(
            FileInfo,
            await self._http.json("GET", f"{self._path}/info", query={"path": path}),
        )

    async def mkdir(self, path: str) -> None:
        """Creates a directory, and the ones above it. It can be there already."""
        await self._http.json(
            "POST", f"{self._path}/directories", json={"path": path}, repeatable=True
        )

    async def move(self, source: str, target: str, *, overwrite: bool = False) -> None:
        """Moves or renames a file or a directory. ``target`` is its new path,
        whose directory is created. If something is there already, this raises an
        ``ApiError`` with the code ``file_exists``, unless you pass
        ``overwrite=True``."""
        await self._http.json(
            "POST",
            f"{self._path}/move",
            json={"from": source, "to": target, "overwrite": overwrite},
        )

    async def delete(self, path: str, *, recursive: bool = False) -> None:
        """Deletes a file or an empty directory. With ``recursive=True``, it
        deletes a directory and everything in it."""
        await self._http.json(
            "DELETE",
            self._path,
            query={"path": path, "recursive": "true" if recursive else None},
        )
