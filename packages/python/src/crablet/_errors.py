from __future__ import annotations


class CrabletError(Exception):
    """The base of every error the SDK raises."""


class ApiError(CrabletError):
    """The API answered with an error."""

    def __init__(self, status: int, code: str | None, message: str) -> None:
        super().__init__(message)
        #: The HTTP status.
        self.status = status
        #: What went wrong, such as ``sandbox_limit_reached``. None when the
        #: answer didn't come from the API, such as a proxy's.
        self.code = code
        self.message = message

    def __reduce__(self) -> tuple[object, ...]:
        return type(self), (self.status, self.code, self.message)


class ConnectionError(CrabletError):
    """The API couldn't be reached, or the connection broke."""


class SnapshotFailedError(CrabletError):
    """A snapshot couldn't be made from its Docker image. The message says why."""

    def __init__(self, snapshot_id: str, reason: str) -> None:
        super().__init__(reason)
        self.snapshot_id = snapshot_id

    def __reduce__(self) -> tuple[object, ...]:
        return type(self), (self.snapshot_id, self.args[0])


class _CommandError(CrabletError):
    def __init__(self, message: str, command_id: str, stdout: str, stderr: str) -> None:
        super().__init__(message)
        self.command_id = command_id
        #: The output that arrived before.
        self.stdout = stdout
        self.stderr = stderr

    def __reduce__(self) -> tuple[object, ...]:
        return type(self), (self.args[0], self.command_id, self.stdout, self.stderr)


class CommandLostError(_CommandError):
    """Nobody saw the command end, for example because its sandbox expired or was
    deleted first, or paused without its memory."""


class CommandTimeoutError(_CommandError):
    """The command took longer than ``timeout``, and was stopped."""
