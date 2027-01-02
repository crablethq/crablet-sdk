from __future__ import annotations

import builtins
from collections.abc import AsyncIterator, Mapping, Sequence
from dataclasses import asdict, dataclass
from types import TracebackType
from typing import Any, Literal
from urllib.parse import quote

from .._errors import SnapshotFailedError
from .._io_async import HttpClient, sleep
from .._types import (
    SandboxImage,
    SandboxInfo,
    SandboxSize,
    SandboxStatus,
    SandboxUser,
    Secret,
    SnapshotInfo,
    SnapshotPage,
    Usage,
    parse,
)
from ._http import AsyncHttp
from ._sandbox import AsyncSandbox, AsyncSandboxRef

#: Seconds between looks at a snapshot that is being made.
POLL = 1.0


@dataclass(frozen=True)
class AsyncSandboxPage:
    sandboxes: list[AsyncSandbox]
    page_size: int
    #: On all pages.
    total: int
    #: How many are live now, and how many may be at once.
    live: int
    live_limit: int


class AsyncSandboxes:
    def __init__(self, http: AsyncHttp) -> None:
        """Use ``crablet.sandboxes``."""
        self._http = http

    async def create(
        self,
        *,
        image: SandboxImage | None = None,
        snapshot_id: str | None = None,
        repo: str | None = None,
        size: SandboxSize | None = None,
        user: SandboxUser | None = None,
        idle_timeout_seconds: int | None = None,
        timeout_seconds: int | None = None,
        name: str | None = None,
        labels: Mapping[str, str] | None = None,
        env: Mapping[str, str] | None = None,
        allowed_hosts: Sequence[str] | None = None,
        secrets: Sequence[Secret] = (),
    ) -> AsyncSandbox:
        """Starts a sandbox, and returns when it is running.

        :param image: What it starts with. Default: ``base``.
        :param snapshot_id: Start from this snapshot's files instead of an image.
        :param repo: The HTTPS address of a Git repository to start with. A command
            clones it and runs its ``.crablet/setup.sh`` and ``.crablet/start.sh``:
            wait for the one with the ID ``sandbox.info.repo.setup_exec_id``. Not
            together with ``snapshot_id``, and not for the ``ci`` image.
        :param size: ``small``, ``medium``, ``large`` or such as ``2cpu-6g``, with 2
            vCPU and 6 GiB. Default: ``small``, or the snapshot's size, or the smallest one
            that the repository was set up with.
        :param user: Who runs its commands and owns its files. ``ubuntu`` has sudo,
            and only the ``base`` image has it. Default: ``root``. A sandbox from a
            snapshot has the snapshot's user.
        :param idle_timeout_seconds: How long nobody uses it before it pauses, from
            60 to 86400, or 0 to never pause. Using it again resumes it. Default:
            600. Not for the ``ci`` image.
        :param timeout_seconds: Deletes it after this long, from 1 to 86400. It
            doesn't pause before that, unless you also set ``idle_timeout_seconds``.
        :param name: For telling sandboxes apart. It doesn't have to be unique.
        :param labels: Your own names and values, at most 50. ``list()`` can filter
            by them.
        :param env: Environment variables of everything that runs in it. Programs in
            it can read them, so a token for a host is safer in ``secrets``. The API
            never returns them. Forks have them, snapshots don't.
        :param allowed_hosts: The only hosts it can reach, besides the ones with a
            secret. Default: the whole Internet.
        :param secrets: Headers to add to its HTTPS requests on their way out.
        """
        if snapshot_id is None and repo is None:
            image = image or "base"
            size = size or "small"
        network: dict[str, Any] | None = None
        if allowed_hosts is not None or secrets:
            network = {
                "allowedHosts": None if allowed_hosts is None else list(allowed_hosts),
                "secrets": [asdict(secret) for secret in secrets],
            }
        answer = await self._http.json(
            "POST",
            "/sandboxes",
            json={
                "image": image,
                "snapshotId": snapshot_id,
                "repo": repo,
                "size": size,
                "user": user,
                "idleTimeoutSeconds": idle_timeout_seconds,
                "timeoutSeconds": timeout_seconds,
                "name": name,
                "labels": labels,
                "env": env,
                "network": network,
            },
        )
        return AsyncSandbox(self._http, parse(SandboxInfo, answer))

    async def get(self, id: str) -> AsyncSandbox:
        """Also finds one that stopped."""
        answer = await self._http.json("GET", f"/sandboxes/{quote(id, safe='')}")
        return AsyncSandbox(self._http, parse(SandboxInfo, answer))

    async def list(
        self,
        *,
        page: int = 1,
        sort: Literal["created", "ends", "status", "size"] = "created",
        order: Literal["asc", "desc"] = "desc",
        status: Sequence[SandboxStatus] | None = None,
        labels: Mapping[str, str] | None = None,
    ) -> AsyncSandboxPage:
        """One page of 25, the newest first unless you choose otherwise.

        :param status: Only the ones with one of these, such as ``["running"]``.
        :param labels: Only the ones that have all of these.
        """
        answer = await self._http.json(
            "GET",
            "/sandboxes",
            query={
                "page": page,
                "sort": sort,
                "order": order,
                "status": None if status is None else list(status),
                "label": [f"{key}={value}" for key, value in (labels or {}).items()],
            },
        )
        return AsyncSandboxPage(
            sandboxes=[
                AsyncSandbox(self._http, parse(SandboxInfo, item)) for item in answer["sandboxes"]
            ],
            page_size=answer["pageSize"],
            total=answer["total"],
            live=answer["live"],
            live_limit=answer["liveLimit"],
        )

    async def all(
        self,
        *,
        sort: Literal["created", "ends", "status", "size"] = "created",
        order: Literal["asc", "desc"] = "desc",
        status: Sequence[SandboxStatus] | None = None,
        labels: Mapping[str, str] | None = None,
    ) -> AsyncIterator[AsyncSandbox]:
        """Every sandbox, page by page as you go. Stopped ones are included unless
        ``status`` leaves them out."""
        # New ones can move a sandbox to the next page.
        seen: builtins.set[str] = set()
        page = 1
        while True:
            answer = await self.list(
                page=page, sort=sort, order=order, status=status, labels=labels
            )
            for sandbox in answer.sandboxes:
                if sandbox.id not in seen:
                    seen.add(sandbox.id)
                    yield sandbox
            if len(answer.sandboxes) < answer.page_size:
                return
            page += 1


class AsyncSnapshots:
    def __init__(self, http: AsyncHttp) -> None:
        """Use ``crablet.snapshots``."""
        self._http = http

    async def create_from_image(
        self,
        image: str,
        *,
        name: str | None = None,
        username: str | None = None,
        password: str | None = None,
    ) -> SnapshotInfo:
        """Starts to make one from a Docker image that is based on Debian, Ubuntu
        or Alpine: with its files and environment variables. That takes some
        seconds to some minutes, so ``wait_until_ready()`` comes next. A large
        sandbox does the work, which counts and costs like any other.

        :param name: For telling snapshots apart. It doesn't have to be unique.
        :param username: For the registry of a private image.
        :param password: The same. It can be an access token. Crablet uses it once
            and doesn't store it.
        """
        registry = None
        if username is not None or password is not None:
            registry = {"username": username, "password": password}
        answer = await self._http.json(
            "POST",
            "/snapshots",
            json={"fromImage": image, "name": name, "registry": registry},
        )
        return parse(SnapshotInfo, answer)

    async def wait_until_ready(self, id: str) -> SnapshotInfo:
        """Raises ``SnapshotFailedError`` if it can't be made."""
        while True:
            info = await self.get(id)
            if info.status == "ready":
                return info
            if info.status == "failed":
                raise SnapshotFailedError(id, info.failure or "It failed")
            await sleep(POLL)

    async def get(self, id: str) -> SnapshotInfo:
        return parse(
            SnapshotInfo,
            await self._http.json("GET", f"/snapshots/{quote(id, safe='')}"),
        )

    async def list(self, *, page: int = 1) -> SnapshotPage:
        """One page of 25, the newest first."""
        return parse(
            SnapshotPage,
            await self._http.json("GET", "/snapshots", query={"page": page}),
        )

    async def all(self) -> AsyncIterator[SnapshotInfo]:
        """Every snapshot, page by page as you go."""
        seen: builtins.set[str] = set()
        page = 1
        while True:
            answer = await self.list(page=page)
            for snapshot in answer.snapshots:
                if snapshot.id not in seen:
                    seen.add(snapshot.id)
                    yield snapshot
            if len(answer.snapshots) < answer.page_size:
                return
            page += 1

    async def delete(self, id: str) -> None:
        """Sandboxes that started from it keep running."""
        await self._http.json("DELETE", f"/snapshots/{quote(id, safe='')}")


class AsyncCrablet:
    """The Crablet API, in the workspace that the API key belongs to.

    :param api_key: Default: the ``CRABLET_API_KEY`` environment variable.
    :param base_url: Default: the ``CRABLET_API_URL`` environment variable, or
        production.
    :param max_retries: How often to repeat a request that failed on the way or
        on the server. Requests that aren't safe to repeat, such as creating a
        sandbox or running a command, are never repeated.
    :param user_agent: Names your program, in front of the SDK's own User-Agent.
    :param headers: Added to every request.
    :param http_client: Used instead of the SDK's own. You close it.
    """

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        max_retries: int = 2,
        user_agent: str | None = None,
        headers: Mapping[str, str] | None = None,
        http_client: HttpClient | None = None,
    ) -> None:
        self._http = AsyncHttp(
            api_key=api_key,
            base_url=base_url,
            max_retries=max_retries,
            user_agent=user_agent,
            headers=headers,
            http_client=http_client,
        )
        self.sandboxes = AsyncSandboxes(self._http)
        self.snapshots = AsyncSnapshots(self._http)

    def sandbox(self, id: str) -> AsyncSandboxRef:
        """A sandbox whose ID you know, without asking the API about it."""
        return AsyncSandboxRef(self._http, id)

    async def usage(self, *, page: int = 1) -> Usage:
        """What the workspace used this calendar month (UTC)."""
        return parse(Usage, await self._http.json("GET", "/usage", query={"page": page}))

    async def close(self) -> None:
        await self._http.close()

    async def __aenter__(self) -> AsyncCrablet:
        return self

    async def __aexit__(
        self,
        kind: type[BaseException] | None,
        error: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        await self.close()
