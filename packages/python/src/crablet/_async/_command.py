from __future__ import annotations

import json
from collections.abc import AsyncIterator, Callable
from urllib.parse import quote

import httpx

from .._errors import CommandLostError, ConnectionError, CrabletError
from .._events import EventParser
from .._io_async import sleep
from .._types import (
    CommandEnd,
    CommandInfo,
    CommandOutput,
    CommandResult,
    Signal,
    parse,
)
from ._http import SILENCE, AsyncHttp


class AsyncCommand:
    """A command that runs in a sandbox, whether or not anyone is watching."""

    def __init__(self, http: AsyncHttp, sandbox_id: str, id: str) -> None:
        """Use ``sandbox.start()`` or ``sandbox.command()``."""
        #: Get the command back with ``sandbox.command(id)``.
        self.id = id
        self.sandbox_id = sandbox_id
        self._http = http
        self._path = f"/sandboxes/{quote(sandbox_id, safe='')}/execs/{quote(id, safe='')}"

    def __repr__(self) -> str:
        return f"{type(self).__name__}(id={self.id!r}, sandbox_id={self.sandbox_id!r})"

    async def get(self) -> CommandInfo:
        """Its status now, and the last 64 KiB of each output stream."""
        return parse(CommandInfo, await self._http.json("GET", self._path))

    async def stream(
        self, *, after: str | None = None
    ) -> AsyncIterator[CommandOutput | CommandEnd]:
        """Its output from the start, also of a command that already ended, and
        then live until it ends. The last event is a ``CommandEnd``. A connection
        that breaks is continued where it was. Leaving the loop doesn't stop the
        command.

        ``after`` starts behind the event with this ID.
        """
        async for event in self._follow(after, lambda: False):
            yield event

    async def _follow(
        self, after: str | None, given_up: Callable[[], bool]
    ) -> AsyncIterator[CommandOutput | CommandEnd]:
        """Also ends, without a ``CommandEnd``, once ``given_up``. The API sends
        something every 15 seconds, so that is noticed."""
        failures = 0
        while True:
            headers = {"Accept": "text/event-stream"}
            if after is not None:
                headers["Last-Event-ID"] = after
            cause: Exception | None = None
            try:
                async with self._http.stream(
                    "GET", f"{self._path}/stream", headers=headers, read_timeout=SILENCE
                ) as response:
                    parser = EventParser()
                    async for chunk in response.aiter_bytes():
                        if given_up():
                            return
                        for event in parser.feed(chunk):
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
            except httpx.TransportError as error:
                cause = error
            if given_up():
                return
            failures += 1
            if failures > self._http.max_retries:
                raise ConnectionError("The command's output was cut off") from cause
            await sleep(0.5 * 2 ** (failures - 1))

    async def wait(
        self,
        *,
        on_stdout: Callable[[str], object] | None = None,
        on_stderr: Callable[[str], object] | None = None,
    ) -> CommandResult:
        """Waits until it ends, and gives its exit code and all its output."""
        return await self._wait(on_stdout, on_stderr, lambda: False)

    async def _wait(
        self,
        on_stdout: Callable[[str], object] | None,
        on_stderr: Callable[[str], object] | None,
        given_up: Callable[[], bool],
    ) -> CommandResult:
        output: dict[str, list[str]] = {"stdout": [], "stderr": []}
        callbacks = {"stdout": on_stdout, "stderr": on_stderr}
        async for event in self._follow(None, given_up):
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

    async def kill(self, signal: Signal = "SIGTERM") -> CommandInfo:
        """Sends a signal to the command and the processes it started, and waits
        up to two seconds for it to end. One that handles the signal can still
        be ``running`` in the answer; SIGKILL ends it."""
        return parse(
            CommandInfo,
            await self._http.json(
                "POST", f"{self._path}/kill", json={"signal": signal}, repeatable=True
            ),
        )

    async def _abandon(self) -> None:
        """Ends it, now that nobody waits for it any more."""
        try:
            if (await self.kill()).status == "running":
                await self.kill("SIGKILL")
        except CrabletError:
            pass  # It ends with the sandbox.
