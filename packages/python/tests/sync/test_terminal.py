# Made from tests/async/test_terminal.py by scripts/make_sync.py. Edit that instead.
from __future__ import annotations

import json
import threading
from base64 import b64decode
from collections.abc import Callable, Iterator
from contextlib import contextmanager

import pytest
from server import Api, failure, raw, sandbox
from websockets.exceptions import ConnectionClosed
from websockets.sync.server import ServerConnection, serve

from crablet import ApiError, Crablet, CrabletError


@contextmanager
def shell(handler: Callable[[ServerConnection], None]) -> Iterator[str]:
    with serve(handler, "127.0.0.1", 0) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.socket.getsockname()[1]}"
        finally:
            server.shutdown()
            thread.join()


def test_types_resizes_and_acknowledges_what_was_read() -> None:
    seen: list[object] = []

    def handler(socket: ServerConnection) -> None:
        assert socket.request
        seen.append((socket.request.path, socket.request.headers["Authorization"]))
        socket.send(b"$ ")
        for _ in range(3):
            message = socket.recv()
            seen.append(message if isinstance(message, bytes) else json.loads(message))
        socket.send(b"bye")

    with shell(handler) as url:
        with Crablet(api_key="crb_test", base_url=url) as crablet:
            with crablet.sandbox("sbx_1").open_terminal(cols=100, rows=30) as terminal:
                assert terminal.read() == b"$ "
                assert terminal.closed is None
                terminal.write("ls\r")
                terminal.resize(120, 40)
                assert [chunk for chunk in terminal] == [b"bye"]
                assert terminal.closed == "exited"
                terminal.write("too late")
    assert seen == [
        ("/v1/sandboxes/sbx_1/terminal?cols=100&rows=30", "Bearer crb_test"),
        {"type": "ack", "bytes": 2},
        b"ls\r",
        {"type": "resize", "cols": 120, "rows": 40},
    ]


def test_opens_a_shell_of_its_own_and_says_how_it_ended() -> None:
    seen: list[object] = []

    def handler(socket: ServerConnection) -> None:
        assert socket.request
        seen.append(socket.request.path)
        seen.append(json.loads(b64decode(socket.request.headers["X-Crablet-Env"])))
        socket.send(b"bye")
        socket.send(json.dumps({"type": "exit", "exitCode": 3}))

    with shell(handler) as url:
        with Crablet(api_key="crb_test", base_url=url) as crablet:
            terminal = crablet.sandbox("sbx_1").open_terminal(
                new=True, cwd="/a b", env={"GREETING": "你好"}
            )
            assert [chunk for chunk in terminal] == [b"bye"]
            assert (terminal.closed, terminal.exit_code) == ("exited", 3)
    assert seen == [
        "/v1/sandboxes/sbx_1/terminal?cols=80&rows=24&new=true&cwd=%2Fa+b",
        {"GREETING": "你好"},
    ]


@pytest.mark.parametrize(("code", "reason"), [(1001, "sandbox_stopped"), (1008, "disconnected")])
def test_says_why_it_closed(code: int, reason: str) -> None:
    with shell(lambda socket: socket.close(code)) as url:
        with Crablet(api_key="crb_test", base_url=url) as crablet:
            terminal = crablet.sandbox("sbx_1").open_terminal()
            assert terminal.read() == b""
            assert terminal.closed == reason
            terminal.close()
            assert terminal.closed == reason


def test_can_be_closed_from_here() -> None:
    def handler(socket: ServerConnection) -> None:
        with pytest.raises(ConnectionClosed):
            socket.recv()

    with shell(handler) as url:
        with Crablet(api_key="crb_test", base_url=url) as crablet:
            terminal = crablet.sandbox("sbx_1").open_terminal()
            terminal.close()
            assert terminal.closed == "closed"
            assert terminal.read() == b""


def test_explains_why_it_didnt_open(api: Api) -> None:
    api.expect(raw(404), failure(404, "not_found"), raw(409), sandbox(status="paused"))
    with Crablet(api_key="crb_test", base_url=api.url) as crablet:
        with pytest.raises(ApiError, match="not_found"):
            crablet.sandbox("sbx_1").open_terminal()
        with pytest.raises(CrabletError, match="sbx_1 is paused"):
            crablet.sandbox("sbx_1").open_terminal()
