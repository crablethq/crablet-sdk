# Made from src/crablet/_async/_terminal.py by scripts/make_sync.py. Edit that instead.
from __future__ import annotations

import json
from collections.abc import Iterator
from types import TracebackType
from typing import TYPE_CHECKING, Literal
from urllib.parse import quote, urlencode

from .._errors import ConnectionError, CrabletError
from .._types import SandboxInfo, parse
from ._http import Http

if TYPE_CHECKING:
    from websockets.sync.client import ClientConnection


class Terminal:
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

    def __iter__(self) -> Iterator[bytes]:
        while chunk := self.read():
            yield chunk

    def read(self) -> bytes:
        """The next piece of output, or ``b""`` once the terminal closed."""
        from websockets.exceptions import ConnectionClosed

        try:
            chunk = self._socket.recv(decode=False)
            self._control({"type": "ack", "bytes": len(chunk)})
            return chunk
        except ConnectionClosed:
            return b""

    def write(self, data: str | bytes) -> None:
        """Types into the shell. Enter is ``\\r``, and Ctrl-C is ``\\x03``."""
        self._send(data.encode() if isinstance(data, str) else data)

    def resize(self, cols: int, rows: int) -> None:
        self._control({"type": "resize", "cols": cols, "rows": rows})

    def close(self) -> None:
        """Disconnects. The shell keeps running."""
        if self._socket.close_code is None:
            self._closed_here = True
        self._socket.close()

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

    def _control(self, message: dict[str, object]) -> None:
        self._send(json.dumps(message))

    def _send(self, data: str | bytes) -> None:
        from websockets.exceptions import ConnectionClosed

        try:
            self._socket.send(data)
        except ConnectionClosed:
            pass  # As `closed` says.

    def __enter__(self) -> Terminal:
        return self

    def __exit__(
        self,
        kind: type[BaseException] | None,
        error: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self.close()


def open_terminal(http: Http, sandbox_id: str, cols: int, rows: int) -> Terminal:
    try:
        from websockets.exceptions import WebSocketException
        from websockets.sync.client import connect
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
        return Terminal(opening.__enter__())
    except (OSError, WebSocketException) as error:
        # The refusal has no readable body, so ask about the sandbox.
        sandbox = parse(SandboxInfo, http.json("GET", path))
        if sandbox.managed_by:
            raise CrabletError(
                f"Sandbox {sandbox_id} runs a CI job, so it has no terminal"
            ) from error
        if sandbox.status != "running":
            raise CrabletError(f"Sandbox {sandbox_id} is {sandbox.status}") from error
        raise ConnectionError(f"The terminal didn't open: {error}") from error
