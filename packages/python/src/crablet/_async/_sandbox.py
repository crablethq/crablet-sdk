from __future__ import annotations

from collections.abc import Callable, Mapping
from types import TracebackType
from urllib.parse import quote

from .._errors import CommandLostError, CommandTimeoutError, CrabletError
from .._io_async import After, finish, sleep
from .._types import (
    CommandResult,
    SandboxInfo,
    SandboxStatus,
    Signal,
    SnapshotInfo,
    System,
    parse,
)
from ._command import AsyncCommand, AsyncConnection
from ._files import AsyncFiles
from ._http import AsyncHttp
from ._previews import AsyncPreviews
from ._terminal import AsyncTerminal, open_terminal

POLL = 1.0


class AsyncSandboxRef:
    """A sandbox by its ID: everything you can do with one, without asking the
    API about it first."""

    def __init__(self, http: AsyncHttp, id: str) -> None:
        """Use ``crablet.sandbox(id)``."""
        self.id = id
        self.files = AsyncFiles(http, id)
        self.previews = AsyncPreviews(http, id)
        self._http = http
        self._path = f"/sandboxes/{quote(id, safe='')}"

    def __repr__(self) -> str:
        return f"{type(self).__name__}(id={self.id!r})"

    async def get(self) -> SandboxInfo:
        """What the API says about it now."""
        return self._updated(await self._http.json("GET", self._path))

    async def run(
        self,
        command: str,
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        timeout: float | None = None,
        on_stdout: Callable[[str], object] | None = None,
        on_stderr: Callable[[str], object] | None = None,
    ) -> CommandResult:
        """Runs a command in ``bash``, waits for it, and gives its exit code and
        all its output. A command that fails doesn't raise: check ``exit_code``.
        For output too big for memory, use ``start()`` and ``stream()``.

        After ``timeout`` seconds the command is stopped, and this raises
        ``CommandTimeoutError``.
        """
        started = await finish(self._start(command, cwd, env), AsyncCommand._discard)
        result: CommandResult | CommandLostError
        try:
            async with After(timeout, started._abandon) as timer:
                result = await started._wait(on_stdout, on_stderr, timer.overdue)
        except CommandLostError as error:
            if not timer.fired:
                raise
            result = error
        except Exception:
            raise
        except BaseException:
            # Ctrl-C, or a cancelled task.
            await started._abandon()
            raise
        if timer.fired or isinstance(result, CommandLostError):
            raise CommandTimeoutError(
                f"Command {started.id} took longer than {timeout} seconds",
                started.id,
                result.stdout,
                result.stderr,
            )
        return result

    async def start(
        self,
        command: str,
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
    ) -> AsyncCommand:
        """Starts a command that keeps running, and doesn't wait for it."""
        answer = await self._http.json(
            "POST",
            f"{self._path}/exec",
            json={"command": command, "cwd": cwd, "env": env, "detach": True},
        )
        return self.command(answer["execId"])

    async def _start(
        self, command: str, cwd: str | None, env: Mapping[str, str] | None
    ) -> AsyncCommand:
        """Starts a command whose output then comes on the same connection."""
        connection = AsyncConnection(
            self._http,
            "POST",
            f"{self._path}/exec",
            headers={"Accept": "text/event-stream"},
            json={"command": command, "cwd": cwd, "env": env, "detach": True},
        )
        await connection.open()
        try:
            id = await connection.started()
        except BaseException:
            await connection.close()
            raise
        if connection.has_events:
            return AsyncCommand(self._http, self.id, id, connection)
        await connection.close()
        return self.command(id)

    def command(self, id: str) -> AsyncCommand:
        """A command that was started before, by its ID."""
        return AsyncCommand(self._http, self.id, id)

    async def open_terminal(
        self,
        *,
        cols: int = 80,
        rows: int = 24,
        new: bool = False,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
    ) -> AsyncTerminal:
        """Connects to the sandbox's interactive shell. Needs
        ``pip install 'crablet[terminal]'``.

        :param new: Opens a shell of its own, which ends when the connection does,
            instead of the one that keeps running.
        :param cwd: Where a ``new`` shell starts: an absolute path. Default:
            ``/workspace``.
        :param env: Environment variables of a ``new`` shell, at most about 24 KB.
        """
        return await open_terminal(self._http, self.id, cols, rows, new, cwd, env)

    async def system(self) -> System:
        """What the machine is doing: CPU, memory, disk, processes and the ports
        that something listens on. This doesn't count as using the sandbox, so
        watching one doesn't keep it from pausing. It raises an ``ApiError`` while
        the sandbox is paused."""
        return parse(System, await self._http.json("GET", f"{self._path}/system"))

    async def kill_process(self, pid: int, signal: Signal = "SIGTERM") -> None:
        """Sends a signal to any process in it, by the ``pid`` that ``system()``
        gives, and waits up to a second for it to end. For a command that you
        started, use ``command.kill()``, which also reaches what the command
        started."""
        await self._http.json("POST", f"{self._path}/processes/{pid}/kill", json={"signal": signal})

    async def snapshot(self, *, name: str | None = None) -> SnapshotInfo:
        """Saves its files. It keeps running. Start others from them with
        ``crablet.sandboxes.create(snapshot_id=...)``. To copy what runs in it
        too, use ``fork()``."""
        return parse(
            SnapshotInfo,
            await self._http.json("POST", f"{self._path}/snapshots", json={"name": name}),
        )

    async def fork(
        self,
        *,
        count: int = 1,
        name: str | None = None,
        labels: Mapping[str, str] | None = None,
        idle_timeout_seconds: int | None = None,
        timeout_seconds: int | None = None,
    ) -> list[AsyncSandbox]:
        """Starts copies of it, all from the same moment, and returns when they
        are running. What runs in it goes on in each of them, by itself;
        ``info.kept`` is ``files`` for a copy that has only the files. Its
        terminals end, but you can connect again. A paused sandbox stays paused.
        If one copy can't start, none stays.

        :param count: How many copies, from 1 to 100.
        :param name: The name of every copy. Default: the sandbox's.
        :param labels: The labels of every copy. Default: the sandbox's.
        :param idle_timeout_seconds: How long nobody uses a copy before it pauses,
            from 60 to 86400, or 0 to never pause. Without this and
            ``timeout_seconds``, the copies have what the sandbox has. With only
            one of them, they have only that one.
        :param timeout_seconds: Deletes each copy this long from now, from 1 to
            86400.
        """
        answer = await self._http.json(
            "POST",
            f"{self._path}/fork",
            json={
                "count": count,
                "name": name,
                "labels": labels,
                "idleTimeoutSeconds": idle_timeout_seconds,
                "timeoutSeconds": timeout_seconds,
            },
        )
        return [AsyncSandbox(self._http, parse(SandboxInfo, item)) for item in answer["sandboxes"]]

    async def pause(self) -> SandboxInfo:
        """Saves its files and its memory and stops it, and returns when it is
        paused. Using it within 30 days resumes it, and what ran in it goes on. If
        ``kept`` is ``files``, only those were saved, and its commands ended."""
        answer = await self._http.json("POST", f"{self._path}/pause", repeatable=True)
        return await self._settle(self._updated(answer), "pausing", "paused")

    async def resume(
        self,
        *,
        idle_timeout_seconds: int | None = None,
        timeout_seconds: int | None = None,
        restart: bool = False,
    ) -> SandboxInfo:
        """Lets it go on where it paused, and returns when it is running. Using
        it does this too, so call it to have it ready, or to change its timeout.

        :param idle_timeout_seconds: How long nobody uses it before it pauses, from
            60 to 86400, or 0 to never pause. Without this and ``timeout_seconds``,
            it keeps what it had. With only one of them, the other ends.
        :param timeout_seconds: Deletes it this long from now, from 1 to 86400.
        :param restart: Starts it with its files only, even if its processes could
            go on.
        """
        answer = await self._http.json(
            "POST",
            f"{self._path}/resume",
            json={
                "idleTimeoutSeconds": idle_timeout_seconds,
                "timeoutSeconds": timeout_seconds,
                "restart": restart or None,
            },
            repeatable=True,
        )
        return await self._settle(self._updated(answer), "resuming", "running")

    async def delete(self) -> SandboxInfo:
        """Stops it and deletes everything in it. The answer can still be
        ``stopping``; it stops without your help. Deleting it again does no harm."""
        return self._updated(await self._http.json("DELETE", self._path))

    async def _settle(
        self, info: SandboxInfo, during: SandboxStatus, after: SandboxStatus
    ) -> SandboxInfo:
        while info.status == during:
            await sleep(POLL)
            info = await self.get()
        if info.status != after:
            raise CrabletError(f"Sandbox {self.id} is {info.status} instead of {after}")
        return info

    def _updated(self, answer: Mapping[str, object]) -> SandboxInfo:
        return parse(SandboxInfo, answer)


class AsyncSandbox(AsyncSandboxRef):
    """A sandbox, with what the API last said about it. As a context manager, it
    is deleted at the end of the block."""

    def __init__(self, http: AsyncHttp, info: SandboxInfo) -> None:
        """Use ``crablet.sandboxes.create()`` or ``crablet.sandboxes.get()``."""
        super().__init__(http, info.id)
        #: As of its creation, or your last ``get()``, ``pause()``, ``resume()``
        #: or ``delete()``. It doesn't change by itself.
        self.info = info

    def __repr__(self) -> str:
        return f"{type(self).__name__}({self.info!r})"

    def _updated(self, answer: Mapping[str, object]) -> SandboxInfo:
        self.info = super()._updated(answer)
        return self.info

    async def __aenter__(self) -> AsyncSandbox:
        return self

    async def __aexit__(
        self,
        kind: type[BaseException] | None,
        error: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        await self.delete()
