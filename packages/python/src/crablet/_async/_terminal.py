from __future__ import annotations

import json
from collections.abc import AsyncIterator
from types import TracebackType
from typing import TYPE_CHECKING, Literal
from urllib.parse import quote, urlencode

from .._errors import ConnectionError, CrabletError
from .._types import SandboxInfo, parse
from ._http import AsyncHttp

if TYPE_CHECKING:
    from websockets.asyncio.client import ClientConnection


class AsyncTerminal:
    """A connection to the sandbox's interactive shell. A sandbox has one shell,
    which keeps running when you disconnect; everyone connected shares it.

    Loop over it for what the terminal prints, as raw bytes. Keep reading: the
    shell pauses while 1 MiB waits, and the connection closes after 30 seconds of
    that.
    """

    def __init__(self, socket: ClientConnection) -> None:
        """Use ``sandbox.open_terminal()``."""
        self._socket = socket
        self._closed_here = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        while chunk := await self.read():
            yield chunk

    async def read(self) -> bytes:
        """The next piece of output, or ``b""`` once the terminal closed."""
        from websockets.exceptions import ConnectionClosed

        try:
            chunk = await self._socket.recv(decode=False)
            await self._control({"type": "ack", "bytes": len(chunk)})
            return chunk
        except ConnectionClosed:
            return b""

    async def write(self, data: str | bytes) -> None:
        """Types into the shell. Enter is ``\\r``, and Ctrl-C is ``\\x03``."""
        await self._send(data.encode() if isinstance(data, str) else data)

    async def resize(self, cols: int, rows: int) -> None:
        await self._control({"type": "resize", "cols": cols, "rows": rows})

    async def close(self) -> None:
        """Disconnects. The shell keeps running."""
        if self._socket.close_code is None:
            self._closed_here = True
        await self._socket.close()

    @property
    def closed(
        self,
    ) -> Literal["exited", "sandbox_stopped", "closed", "disconnected"] | None:
        """Why the connection ended, or None while it is open.

        ``exited``: the shell ended, and opening the terminal again starts a new
        one. ``closed``: you closed it. ``disconnected``: the connection broke,
        so open it again to carry on.
        """
        code = self._socket.close_code
        if code is None:
            return None
        if self._closed_here:
            return "closed"
        return {1000: "exited", 1001: "sandbox_stopped"}.get(code, "disconnected")  # type: ignore[return-value]

    async def _control(self, message: dict[str, object]) -> None:
        await self._send(json.dumps(message))

    async def _send(self, data: str | bytes) -> None:
        from websockets.exceptions import ConnectionClosed

        try:
            await self._socket.send(data)
        except ConnectionClosed:
            pass  # As `closed` says.

    async def __aenter__(self) -> AsyncTerminal:
        return self

    async def __aexit__(
        self,
        kind: type[BaseException] | None,
        error: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        await self.close()


async def open_terminal(http: AsyncHttp, sandbox_id: str, cols: int, rows: int) -> AsyncTerminal:
    try:
        from websockets.asyncio.client import connect
        from websockets.exceptions import WebSocketException
    except ImportError as error:
        raise CrabletError(
            "The terminal needs one more package: pip install 'crablet[terminal]'"
        ) from error

    path = f"/sandboxes/{quote(sandbox_id, safe='')}"
    size = urlencode({"cols": cols, "rows": rows})
    url, headers = http.web_socket(f"{path}/terminal?{size}")
    try:
        # Entered by hand, as it stays open for longer than this function runs.
        opening = connect(url, additional_headers=headers, max_size=None)
        return AsyncTerminal(await opening.__aenter__())
    except (OSError, WebSocketException) as error:
        # The refusal has no readable body, so ask about the sandbox.
        sandbox = parse(SandboxInfo, await http.json("GET", path))
        if sandbox.managed_by:
            raise CrabletError(
                f"Sandbox {sandbox_id} runs a CI job, so it has no terminal"
            ) from error
        if sandbox.status != "running":
            raise CrabletError(f"Sandbox {sandbox_id} is {sandbox.status}") from error
        raise ConnectionError(f"The terminal didn't open: {error}") from error
