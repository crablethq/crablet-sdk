"""The API's objects. Fields that the API adds later are ignored."""

from __future__ import annotations

import re
import typing
from collections.abc import Mapping
from dataclasses import dataclass, fields
from datetime import datetime
from functools import cache
from types import NoneType, UnionType
from typing import Any, Literal, TypeVar, Union

SandboxImage = Literal["base", "ci"]
SnapshotStatus = Literal["building", "ready", "failed"]
#: ``small``, ``medium``, ``large`` or your own vCPU and GiB of memory, such as
#: ``2cpu-6g``.
SandboxSize = str
SandboxUser = Literal["root", "ubuntu"]
SandboxStatus = Literal[
    "creating", "running", "pausing", "paused", "resuming", "stopping", "stopped"
]
Signal = Literal["SIGTERM", "SIGINT", "SIGKILL"]


@dataclass(frozen=True)
class Secret:
    """Sets a header on every HTTPS request to exactly this host, on its way out
    of the sandbox. Nothing in the sandbox can read the value."""

    host: str
    header: str
    value: str
    #: The environment variable that programs look for, such as ``GH_TOKEN``. In
    #: the sandbox it holds a placeholder, not the value.
    env: str | None = None

    def __repr__(self) -> str:
        env = "" if self.env is None else f", env={self.env!r}"
        return f"Secret(host={self.host!r}, header={self.header!r}, value=...{env})"


@dataclass(frozen=True)
class SecretRule:
    host: str
    header: str
    #: The environment variable that holds a placeholder for it, if it has one.
    env: str | None = None


@dataclass(frozen=True)
class NetworkRules:
    """A sandbox's network rules, without the secrets' values."""

    #: The hosts it can reach. None means every host.
    allowed_hosts: list[str] | None
    secrets: list[SecretRule]


@dataclass(frozen=True)
class SandboxRepo:
    """The repository that a sandbox was created with."""

    url: str
    #: The directory it is in.
    path: str
    #: The command that gets it ready. Once that has exited with 0, you can work
    #: in it.
    setup_exec_id: str


@dataclass(frozen=True)
class SandboxInfo:
    """A sandbox as the API describes it."""

    id: str
    name: str | None
    #: The ones you gave it.
    labels: dict[str, str]
    workspace_id: str | None
    #: ``custom`` is a snapshot of a Docker image.
    image: SandboxImage | Literal["custom"]
    size: SandboxSize
    #: Who runs its commands and owns its files.
    user: SandboxUser
    #: You can use it while it is ``running`` or ``paused``. Using a paused one
    #: resumes it.
    status: SandboxStatus
    #: How long it may live. None if it has no deadline.
    timeout_seconds: int | None
    #: How long nobody uses it before it pauses. 0 if it never does, None if it
    #: only has a deadline.
    idle_timeout_seconds: int | None
    created_at: datetime
    #: When it is deleted with its files. None while it runs without a deadline.
    expires_at: datetime | None
    paused_at: datetime | None
    stopped_at: datetime | None
    stop_reason: Literal["deleted", "expired", "create_failed", "lost", "no_credit"] | None
    #: ``ci`` for a sandbox that runs a GitHub Actions job.
    managed_by: Literal["ci"] | None
    snapshot_id: str | None
    #: None if it was created without one, and for forks.
    repo: SandboxRepo | None
    #: What it has from before it paused, or of the sandbox or snapshot it started
    #: from. ``memory``: everything, and its processes go on. ``files``: only the
    #: files, so start its processes again.
    kept: Literal["files", "memory"] | None
    #: None means full Internet access and no secrets.
    network: NetworkRules | None


@dataclass(frozen=True)
class SnapshotInfo:
    """A snapshot: the files of a sandbox, without its processes."""

    id: str
    name: str | None
    sandbox_id: str
    contents: Literal["files"]
    #: One from a Docker image is ``building`` first. Sandboxes start only from a
    #: ``ready`` one.
    status: SnapshotStatus
    #: Why it is ``failed``.
    failure: str | None
    #: The Docker image it was made from, if it was.
    from_image: str | None
    image: Literal["base", "custom"]
    #: The smallest size a sandbox from it can have.
    size: SandboxSize
    #: Who runs the commands in sandboxes from it.
    user: SandboxUser
    size_bytes: int
    created_at: datetime
    #: 30 days after you took it or last started a sandbox from it.
    expires_at: datetime


@dataclass(frozen=True)
class SnapshotPage:
    snapshots: list[SnapshotInfo]
    page_size: int
    #: On all pages.
    total: int


@dataclass(frozen=True)
class CommandResult:
    exit_code: int
    stdout: str
    stderr: str


@dataclass(frozen=True)
class CommandInfo:
    """A detached command now, with the last 64 KiB of each output stream."""

    exec_id: str
    #: ``lost``: nobody saw it end, so there is no exit code.
    status: Literal["running", "exited", "lost"]
    exit_code: int | None
    stdout: str
    stderr: str


@dataclass(frozen=True)
class CommandOutput:
    """A piece of a command's output."""

    type: Literal["stdout", "stderr"]
    text: str
    #: Pass it as ``after`` to continue behind this piece.
    id: str


@dataclass(frozen=True)
class CommandEnd:
    """How a command ended. Always the last event."""

    status: Literal["exited", "lost"]
    exit_code: int | None
    type: Literal["end"] = "end"


@dataclass(frozen=True)
class WrittenFile:
    path: str
    size: int


@dataclass(frozen=True)
class FileInfo:
    """Something in the filesystem. For a link, all but ``name``, ``path`` and
    ``link_target`` describes what it points to."""

    name: str
    path: str
    #: ``other`` is a device, a socket, or a link to nothing.
    type: Literal["file", "directory", "other"]
    #: In bytes. None unless it is a file.
    size: int | None
    #: Its permissions in octal, such as ``0644``.
    mode: str
    modified_at: datetime
    #: Where it points, if it is a symbolic link.
    link_target: str | None


@dataclass(frozen=True)
class DirectoryListing:
    path: str
    #: Sorted by name.
    entries: list[FileInfo]
    #: Whether there is more than these 10,000 entries.
    truncated: bool


@dataclass(frozen=True)
class Cpu:
    #: Its vCPUs.
    count: int
    #: How busy they are. 100 is all of them together.
    percent: float


@dataclass(frozen=True)
class Space:
    """Memory or disk."""

    total_bytes: int
    used_bytes: int


@dataclass(frozen=True)
class Process:
    pid: int
    #: The process that started it.
    parent_pid: int
    user: str
    #: Its command line. A very long one is cut off.
    command: str
    #: 100 is one vCPU, so it can be more than that.
    cpu_percent: float
    memory_bytes: int
    started_at: datetime


@dataclass(frozen=True)
class ListeningPort:
    port: int
    #: Whether it only listens on localhost. A preview can't reach it then.
    local_only: bool
    #: The process that listens, if that can be told.
    pid: int | None


@dataclass(frozen=True)
class System:
    """What a sandbox's machine is doing."""

    cpu: Cpu
    memory: Space
    disk: Space
    #: How long it has run since it started or resumed.
    uptime_seconds: float
    #: How many processes there are.
    process_count: int
    #: The busiest first, at most 500.
    processes: list[Process]
    #: The TCP ports that something listens on.
    ports: list[ListeningPort]


@dataclass(frozen=True)
class Preview:
    port: int
    access: Literal["private", "workspace", "link"]
    #: The user a ``private`` preview is for.
    owner_id: str | None
    #: What the server gets as the ``Host`` header.
    host: Literal["localhost", "public"]
    #: Whether its open WebSockets keep the sandbox from pausing only while
    #: something happens in them.
    background: bool
    url: str


@dataclass(frozen=True)
class SandboxUsage:
    id: str
    name: str | None
    vcpu_seconds: float
    memory_gb_seconds: float


@dataclass(frozen=True)
class Usage:
    """What the workspace used this calendar month (UTC)."""

    since: datetime
    vcpu_seconds: float
    memory_gb_seconds: float
    storage_gb_seconds: float
    #: Bytes sent to the Internet. None until it has been measured.
    egress_bytes: int | None
    starts: int
    #: One page of sandboxes, the most compute first.
    sandboxes: list[SandboxUsage]
    page_size: int
    total: int


T = TypeVar("T")


def camel(name: str) -> str:
    return re.sub(r"_(\w)", lambda match: match[1].upper(), name)


_hints = cache(typing.get_type_hints)


def parse(cls: type[T], data: Mapping[str, Any]) -> T:
    """Makes a dataclass from the API's JSON."""
    hints = _hints(cls)  # type: ignore[arg-type]
    return cls(
        **{
            field.name: _value(hints[field.name], data[camel(field.name)])
            for field in fields(cls)  # type: ignore[arg-type]
            if camel(field.name) in data
        }
    )


def _value(hint: Any, value: Any) -> Any:
    origin = typing.get_origin(hint)
    if origin in (Union, UnionType):
        if value is None:
            return None
        return _value(next(a for a in typing.get_args(hint) if a is not NoneType), value)
    if origin is list:
        return [_value(typing.get_args(hint)[0], item) for item in value]
    if hint is datetime:
        # Python 3.10 doesn't know the Z.
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    if isinstance(hint, type) and hasattr(hint, "__dataclass_fields__"):
        return parse(hint, value)
    return value
