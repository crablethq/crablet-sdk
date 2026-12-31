# Made from src/crablet/_async/_command.py by scripts/make_sync.py. Edit that instead.
from __future__ import annotations

import json
from collections.abc import Callable, Iterator
from typing import Any
from urllib.parse import quote

import httpx

from .._errors import CommandLostError, ConnectionError, CrabletError
from .._events import EventParser, ServerSentEvent
from .._io_sync import sleep
from .._types import (
    CommandEnd,
    CommandInfo,
    CommandOutput,
    CommandResult,
    Signal,
    parse,
)
from ._http import SILENCE, Http


class Connection:
    """An answer that sends a command's events."""

    def __init__(self, http: Http, method: str, path: str, **options: Any) -> None:
        self._request = http.stream(method, path, **options)
        self._parser = EventParser()
        self._ready: list[ServerSentEvent] = []

    def open(self) -> None:
        self._response = self._request.__enter__()
        # Not before the answer: a sandbox that resumes first can take longer.
        self._response.request.extensions["timeout"]["read"] = SILENCE
        self._chunks = self._response.iter_bytes()
        type = self._response.headers.get("Content-Type", "")
        #: False: an API that can only answer with the ID of what it started.
        self.has_events = type.startswith("text/event-stream")

    def close(self) -> None:
        self._request.__exit__(None, None, None)

    def events(self) -> Iterator[list[ServerSentEvent]]:
        """The events of each piece that arrives, which can be none."""
        if self._ready:
            yield self._ready
        for chunk in self._chunks:
            yield list(self._parser.feed(chunk))

    def started(self) -> str:
        """The ID of the command that the request started."""
        try:
            if not self.has_events:
                self._response.read()
                return str(self._response.json()["execId"])
            for chunk in self._chunks:
                if events := list(self._parser.feed(chunk)):
                    self._ready = events[1:]
                    return str(json.loads(events[0].data)["execId"])
        except httpx.TransportError as error:
            raise ConnectionError("The API's answer was cut off") from error
        raise ConnectionError("The API's answer was cut off")


class Command:
    """A command that runs in a sandbox, whether or not anyone is watching."""

    def __init__(
        self,
        http: Http,
        sandbox_id: str,
        id: str,
        opened: Connection | None = None,
    ) -> None:
        """Use ``sandbox.start()`` or ``sandbox.command()``."""
        #: Get the command back with ``sandbox.command(id)``.
        self.id = id
        self.sandbox_id = sandbox_id
        self._http = http
        self._opened = opened
        self._path = f"/sandboxes/{quote(sandbox_id, safe='')}/execs/{quote(id, safe='')}"

    def __repr__(self) -> str:
        return f"{type(self).__name__}(id={self.id!r}, sandbox_id={self.sandbox_id!r})"

    def get(self) -> CommandInfo:
        """Its status now, and the last 64 KiB of each output stream."""
        return parse(CommandInfo, self._http.json("GET", self._path))

    def stream(self, *, after: str | None = None) -> Iterator[CommandOutput | CommandEnd]:
        """Its output from the start, also of a command that already ended, and
        then live until it ends. The last event is a ``CommandEnd``. A connection
        that breaks is continued where it was. Leaving the loop doesn't stop the
        command.

        ``after`` starts behind the event with this ID.
        """
        for event in self._follow(after, lambda: False):
            yield event

    def _follow(
        self, after: str | None, given_up: Callable[[], bool]
    ) -> Iterator[CommandOutput | CommandEnd]:
        """Also ends, without a ``CommandEnd``, once ``given_up``. The API sends
        something every 15 seconds, so that is noticed."""
        failures = 0
        while True:
            cause: Exception | None = None
            try:
                # The one that started it has its output from the start.
                connection = self._opened if after is None else None
                self._opened = None
                if not connection:
                    connection = self._connect(after)
                try:
                    for events in connection.events():
                        if given_up():
                            return
                        for event in events:
                            if event.event == "end":
                                yield parse(CommandEnd, json.loads(event.data))
                                return
                            if event.id is None:
                                continue
                            if event.event in ("stdout", "stderr"):
                                after = event.id
                                failures = 0
                                yield CommandOutput(
                                    event.event,  # type: ignore[arg-type]
                                    json.loads(event.data)["text"],
                                    event.id,
                                )
                finally:
                    connection.close()
            except httpx.TransportError as error:
                cause = error
            if given_up():
                return
            failures += 1
            if failures > self._http.max_retries:
                raise ConnectionError("The command's output was cut off") from cause
            sleep(0.5 * 2 ** (failures - 1))

    def _connect(self, after: str | None) -> Connection:
        headers = {"Accept": "text/event-stream"}
        if after is not None:
            headers["Last-Event-ID"] = after
        path = f"{self._path}/stream"
        connection = Connection(self._http, "GET", path, headers=headers, read_timeout=SILENCE)
        connection.open()
        return connection

    def wait(
        self,
        *,
        on_stdout: Callable[[str], object] | None = None,
        on_stderr: Callable[[str], object] | None = None,
    ) -> CommandResult:
        """Waits until it ends, and gives its exit code and all its output."""
        return self._wait(on_stdout, on_stderr, lambda: False)

    def _wait(
        self,
        on_stdout: Callable[[str], object] | None,
        on_stderr: Callable[[str], object] | None,
        given_up: Callable[[], bool],
    ) -> CommandResult:
        output: dict[str, list[str]] = {"stdout": [], "stderr": []}
        callbacks = {"stdout": on_stdout, "stderr": on_stderr}
        for event in self._follow(None, given_up):
            if isinstance(event, CommandEnd):
                if event.exit_code is None:
                    break
                return CommandResult(
                    event.exit_code,
                    "".join(output["stdout"]),
                    "".join(output["stderr"]),
                )
            output[event.type].append(event.text)
            if callback := callbacks[event.type]:
                callback(event.text)
        raise CommandLostError(
            f"Command {self.id} was lost: its sandbox stopped before it ended",
            self.id,
            "".join(output["stdout"]),
            "".join(output["stderr"]),
        )

    def kill(self, signal: Signal = "SIGTERM") -> CommandInfo:
        """Sends a signal to the command and the processes it started, and waits
        up to two seconds for it to end. One that handles the signal can still
        be ``running`` in the answer; SIGKILL ends it."""
        return parse(
            CommandInfo,
            self._http.json("POST", f"{self._path}/kill", json={"signal": signal}, repeatable=True),
        )

    def _discard(self) -> None:
        """Ends it before anyone read its output."""
        if self._opened:
            self._opened.close()
        self._abandon()

    def _abandon(self) -> None:
        """Ends it, now that nobody waits for it any more."""
        try:
            if (self.kill()).status == "running":
                self.kill("SIGKILL")
        except CrabletError:
            pass  # It ends with the sandbox.
