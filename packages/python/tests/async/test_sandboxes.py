from __future__ import annotations

import io
from urllib.parse import parse_qs, urlsplit

import pytest
from server import (
    FILE,
    SANDBOX,
    SNAPSHOT,
    SYSTEM,
    Api,
    answers,
    raw,
    sandbox,
)

from crablet import (
    AsyncCrablet,
    CrabletError,
    NetworkRules,
    SandboxRepo,
    Secret,
    SecretRule,
    SnapshotFailedError,
)

pytestmark = pytest.mark.anyio


def client(api: Api) -> AsyncCrablet:
    return AsyncCrablet(api_key="crb_test", base_url=api.url)


async def test_creates_and_deletes(api: Api) -> None:
    api.expect(sandbox(name="Fix it"), sandbox(status="stopped", stopReason="deleted"))
    async with client(api) as crablet:
        async with await crablet.sandboxes.create(name="Fix it", timeout_seconds=900) as made:
            assert made.info.name == "Fix it"
            assert made.info.expires_at is None
        assert made.info.stop_reason == "deleted"
    assert api.seen == ["POST /v1/sandboxes", "DELETE /v1/sandboxes/sbx_1"]
    assert api.requests[0].json == {
        "image": "base",
        "size": "small",
        "timeoutSeconds": 900,
        "name": "Fix it",
    }


async def test_labels_variables_and_both_timeouts(api: Api) -> None:
    labels = {"team_name": "web"}
    api.expect(
        sandbox(labels=labels),
        answers(
            "SandboxList",
            {
                "sandboxes": [{**SANDBOX, "labels": labels}],
                "pageSize": 25,
                "total": 1,
                "live": 1,
                "liveLimit": 2,
            },
        ),
    )
    async with client(api) as crablet:
        made = await crablet.sandboxes.create(
            labels=labels, env={"MODE": "test"}, timeout_seconds=900, idle_timeout_seconds=60
        )
        assert made.info.labels == labels
        found = await crablet.sandboxes.list(labels=labels, status=["running", "paused"])
        assert [one.id for one in found.sandboxes] == ["sbx_1"]
    assert api.requests[0].json == {
        "image": "base",
        "size": "small",
        "idleTimeoutSeconds": 60,
        "timeoutSeconds": 900,
        "labels": labels,
        "env": {"MODE": "test"},
    }
    assert api.seen[1] == (
        "GET /v1/sandboxes?page=1&sort=created&order=desc"
        "&status=running&status=paused&label=team_name%3Dweb"
    )


async def test_a_snapshots_image_and_size_are_kept(api: Api) -> None:
    api.expect(sandbox(snapshotId="snap_1"))
    async with client(api) as crablet:
        await crablet.sandboxes.create(snapshot_id="snap_1")
    assert api.requests[0].json == {"snapshotId": "snap_1"}


async def test_a_repository_decides_about_the_size(api: Api) -> None:
    url = "https://github.com/acme/app"
    repo = {"url": url, "path": "/workspace/app", "setupExecId": "exec_1"}
    api.expect(sandbox(repo=repo))
    async with client(api) as crablet:
        made = await crablet.sandboxes.create(repo=url)
    assert api.requests[0].json == {"repo": url}
    assert made.info.repo == SandboxRepo(url, "/workspace/app", "exec_1")


async def test_another_user(api: Api) -> None:
    api.expect(sandbox(user="ubuntu"))
    async with client(api) as crablet:
        made = await crablet.sandboxes.create(user="ubuntu")
        assert made.info.user == "ubuntu"
    assert api.requests[0].json["user"] == "ubuntu"


async def test_network_rules(api: Api) -> None:
    rule = {"host": "api.test", "header": "X-Key", "env": "KEY"}
    rules = {"allowedHosts": [], "secrets": [rule]}
    api.expect(sandbox(network=rules))
    secret = Secret(host="api.test", header="X-Key", value="s3cret", env="KEY")
    assert "s3cret" not in repr(secret)
    async with client(api) as crablet:
        made = await crablet.sandboxes.create(allowed_hosts=[], secrets=[secret])
    assert api.requests[0].json["network"] == {
        "allowedHosts": [],
        "secrets": [{**rule, "value": "s3cret"}],
    }
    assert made.info.network == NetworkRules([], [SecretRule("api.test", "X-Key", "KEY")])


async def test_goes_through_all_pages(api: Api) -> None:
    def page(ids: range) -> dict[str, object]:
        found = [{**SANDBOX, "id": f"sbx_{i}"} for i in ids]
        return {"sandboxes": found, "pageSize": 25, "total": 27, "live": 1, "liveLimit": 3}

    # The first one of the second page moved there meanwhile.
    api.expect(
        answers("SandboxList", page(range(25))),
        answers("SandboxList", page(range(24, 27))),
    )
    async with client(api) as crablet:
        ids = [found.id async for found in crablet.sandboxes.all(sort="size", order="asc")]
    assert ids == [f"sbx_{i}" for i in range(27)]
    assert api.seen[1] == "GET /v1/sandboxes?page=2&sort=size&order=asc"


async def test_pauses_and_resumes(api: Api) -> None:
    api.expect(
        sandbox(status="pausing"),
        sandbox(status="paused"),
        sandbox(status="running"),
        sandbox(status="pausing"),
        sandbox(status="stopped", stopReason="lost"),
    )
    async with client(api) as crablet:
        ref = crablet.sandbox("sbx_1")
        assert (await ref.pause()).status == "paused"
        assert (await ref.resume(idle_timeout_seconds=60, restart=True)).status == "running"
        with pytest.raises(CrabletError, match="sbx_1 is stopped instead of paused"):
            await ref.pause()
    assert api.requests[2].json == {"idleTimeoutSeconds": 60, "restart": True}


async def test_forks(api: Api) -> None:
    copies = [{**SANDBOX, "id": id, "kept": "memory"} for id in ("sbx_2", "sbx_3")]
    api.expect(answers("ForkList", {"sandboxes": copies}, 201), sandbox(id="sbx_3"))
    async with client(api) as crablet:
        made = await crablet.sandbox("sbx_1").fork(count=2, name="Try", timeout_seconds=60)
        assert [(copy.id, copy.info.kept) for copy in made] == [
            ("sbx_2", "memory"),
            ("sbx_3", "memory"),
        ]
        await made[1].get()
    assert api.seen == ["POST /v1/sandboxes/sbx_1/fork", "GET /v1/sandboxes/sbx_3"]
    assert api.requests[0].json == {"count": 2, "name": "Try", "timeoutSeconds": 60}


async def test_snapshots(api: Api) -> None:
    one = {"snapshots": [SNAPSHOT], "pageSize": 25, "total": 1}
    api.expect(
        answers("Snapshot", SNAPSHOT, 201),
        answers("Snapshot", SNAPSHOT),
        answers("SnapshotList", one),
        answers("SnapshotList", one),
        raw(204),
    )
    async with client(api) as crablet:
        taken = await crablet.sandbox("sbx_1").snapshot(name="Ready")
        assert await crablet.snapshots.get("snap_1") == taken
        assert (await crablet.snapshots.list()).snapshots == [taken]
        assert [found async for found in crablet.snapshots.all()] == [taken]
        await crablet.snapshots.delete("snap_1")
    assert taken.size_bytes == 1024
    assert api.requests[0].json == {"name": "Ready"}


async def test_a_snapshot_of_a_docker_image(api: Api) -> None:
    building = {**SNAPSHOT, "status": "building", "fromImage": "acme/app", "image": "custom"}
    failed = {**building, "status": "failed", "failure": "Docker could not pull it"}
    api.expect(
        answers("Snapshot", building, 202),
        answers("Snapshot", building),
        answers("Snapshot", {**building, "status": "ready"}),
        answers("Snapshot", building, 202),
        answers("Snapshot", failed),
    )
    async with client(api) as crablet:
        made = await crablet.snapshots.create_from_image(
            "acme/app", name="App", username="me", password="s3cret"
        )
        assert made.status == "building"
        ready = await crablet.snapshots.wait_until_ready(made.id)
        assert (ready.status, ready.from_image) == ("ready", "acme/app")
        await crablet.snapshots.create_from_image("acme/app")
        with pytest.raises(SnapshotFailedError, match="could not pull"):
            await crablet.snapshots.wait_until_ready(made.id)
    registry = {"username": "me", "password": "s3cret"}
    assert api.requests[0].json == {"fromImage": "acme/app", "name": "App", "registry": registry}
    assert api.requests[3].json == {"fromImage": "acme/app"}


async def test_files(api: Api) -> None:
    written = raw(200, b'{"path": "/a b", "size": 9}')
    api.expect(written, written, raw(200, "🦀".encode()), raw(200, b"x" * 100_000))
    async with client(api) as crablet:
        files = crablet.sandbox("sbx_1").files
        await files.write("/a b", io.BytesIO(b"from file"))
        await files.write("/a b", iter([b"one", b"two"]))
        assert await files.read_text("/a b") == "🦀"
        async with files.stream("/a b") as chunks:
            assert sum([len(chunk) async for chunk in chunks]) == 100_000
    assert parse_qs(urlsplit(api.requests[0].path).query) == {"path": ["/a b"]}
    assert [request.body for request in api.requests[:2]] == [b"from file", b"onetwo"]


async def test_browses_and_changes_files(api: Api) -> None:
    listing = {"path": "/workspace", "entries": [FILE], "truncated": False}
    api.expect(
        answers("DirectoryListing", listing),
        answers("FileInfo", FILE),
        *[raw(204)] * 5,
    )
    async with client(api) as crablet:
        files = crablet.sandbox("sbx_1").files
        found = await files.list("/workspace")
        assert found.entries == [await files.info("/workspace/app.py")]
        assert found.entries[0].modified_at.year == 2026
        await files.mkdir("/a b")
        await files.move("/a b", "/c")
        await files.move("/c", "/d", overwrite=True)
        await files.delete("/d")
        await files.delete("/e", recursive=True)
    assert api.requests[2].json == {"path": "/a b"}
    assert api.requests[3].json == {"from": "/a b", "to": "/c", "overwrite": False}
    assert api.requests[4].json["overwrite"] is True
    path = "/v1/sandboxes/sbx_1/files"
    assert [urlsplit(line).path for line in api.seen] == [
        f"GET {path}/list",
        f"GET {path}/info",
        f"POST {path}/directories",
        f"POST {path}/move",
        f"POST {path}/move",
        f"DELETE {path}",
        f"DELETE {path}",
    ]
    assert parse_qs(urlsplit(api.requests[5].path).query) == {"path": ["/d"]}
    assert parse_qs(urlsplit(api.requests[6].path).query)["recursive"] == ["true"]


async def test_looks_at_the_machine(api: Api) -> None:
    api.expect(answers("System", SYSTEM), raw(204))
    async with client(api) as crablet:
        ref = crablet.sandbox("sbx_1")
        system = await ref.system()
        assert system.memory.used_bytes == 1024
        assert system.ports[0].pid == system.processes[0].pid == 42
        await ref.kill_process(42, "SIGKILL")
    assert api.requests[1].json == {"signal": "SIGKILL"}
    assert api.seen[1] == "POST /v1/sandboxes/sbx_1/processes/42/kill"


async def test_previews(api: Api) -> None:
    preview = {
        "port": 3000,
        "access": "workspace",
        "ownerId": None,
        "host": "public",
        "background": True,
        "url": "https://3000-x.test",
    }
    api.expect(answers("Preview", preview), raw(200, b'{"previews": []}'), raw(204))
    async with client(api) as crablet:
        previews = crablet.sandbox("sbx_1").previews
        assert (await previews.open(3000, host="public", background=True)).background
        assert await previews.list() == []
        await previews.close(3000)
    assert api.requests[0].json == {"port": 3000, "host": "public", "background": True}
    assert api.seen[2] == "DELETE /v1/sandboxes/sbx_1/previews/3000"
