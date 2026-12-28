from __future__ import annotations

import io
import pickle
import time
from collections.abc import Awaitable, Callable

import pytest
from server import Api, answers, failure, hang_up, raw, sandbox

from crablet import ApiError, AsyncCrablet, ConnectionError, CrabletError, __version__

pytestmark = pytest.mark.anyio


def client(api: Api, max_retries: int = 2) -> AsyncCrablet:
    return AsyncCrablet(api_key="crb_test", base_url=api.url, max_retries=max_retries)


async def test_sends_the_key_and_who_is_asking(api: Api) -> None:
    api.expect(sandbox())
    async with AsyncCrablet(
        api_key="crb_test", base_url=api.url, user_agent="mine/1.2", headers={"X-Extra": "yes"}
    ) as crablet:
        await crablet.sandboxes.get("sbx_1")
    headers = api.requests[0].headers
    assert headers["authorization"] == "Bearer crb_test"
    assert headers["user-agent"] == f"mine/1.2 crablet-sdk-python/{__version__}"
    assert headers["x-extra"] == "yes"


async def test_an_odd_id_cant_send_it_elsewhere(api: Api) -> None:
    api.expect(sandbox())
    async with client(api) as crablet:
        await crablet.sandbox("../usage?x=").get()
    assert api.seen == ["GET /v1/sandboxes/..%2Fusage%3Fx%3D"]


async def test_reads_the_environment(api: Api, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CRABLET_API_KEY", raising=False)
    with pytest.raises(CrabletError, match="CRABLET_API_KEY"):
        AsyncCrablet()
    monkeypatch.setenv("CRABLET_API_KEY", "crb_env")
    monkeypatch.setenv("CRABLET_API_URL", f"{api.url}/")
    api.expect(sandbox())
    async with AsyncCrablet() as crablet:
        await crablet.sandboxes.get("sbx_1")
    assert api.seen == ["GET /v1/sandboxes/sbx_1"]
    assert api.requests[0].headers["authorization"] == "Bearer crb_env"


async def test_never_shows_the_key(api: Api) -> None:
    api.expect(sandbox())
    async with client(api) as crablet:
        found = await crablet.sandboxes.get("sbx_1")
        shown = repr([crablet, crablet.sandboxes, found, found.command("exec_1"), found.files])
    assert "crb_test" not in shown


async def test_repeats_what_is_safe_to_repeat(api: Api) -> None:
    api.expect(hang_up, failure(502, "provider_error"), sandbox())
    async with client(api) as crablet:
        assert (await crablet.sandboxes.get("sbx_1")).id == "sbx_1"
    assert len(api.requests) == 3


async def test_gives_up_after_max_retries(api: Api) -> None:
    api.expect(raw(500), raw(500))
    async with client(api, max_retries=1) as crablet:
        with pytest.raises(ApiError) as caught:
            await crablet.usage()
    assert caught.value.status == 500


@pytest.mark.parametrize(
    "call",
    [
        lambda crablet: crablet.sandboxes.create(),
        lambda crablet: crablet.sandbox("sbx_1").start("ls"),
        lambda crablet: crablet.sandbox("sbx_1").snapshot(),
    ],
)
async def test_never_repeats_what_isnt(
    api: Api, call: Callable[[AsyncCrablet], Awaitable[object]]
) -> None:
    api.expect(hang_up)
    async with client(api) as crablet:
        with pytest.raises(ConnectionError):
            await call(crablet)
    assert len(api.requests) == 1


async def test_doesnt_repeat_a_reached_limit(api: Api) -> None:
    api.expect(failure(429, "sandbox_limit_reached"))
    async with client(api) as crablet:
        with pytest.raises(ApiError, match="It is sandbox_limit_reached") as caught:
            await crablet.sandbox("sbx_1").resume()
    assert (caught.value.status, caught.value.code) == (429, "sandbox_limit_reached")
    copy = pickle.loads(pickle.dumps(caught.value))
    assert (copy.status, copy.code, str(copy)) == (429, "sandbox_limit_reached", str(caught.value))


async def test_repeats_an_upload_of_bytes_but_not_of_a_stream(api: Api) -> None:
    api.expect(hang_up, raw(200, b'{"path": "/a", "size": 1}'), hang_up)
    async with client(api) as crablet:
        files = crablet.sandbox("sbx_1").files
        assert (await files.write("/a", "x")).size == 1
        with pytest.raises(ConnectionError):
            await files.write("/a", io.BytesIO(b"x"))
    assert len(api.requests) == 3


async def test_waits_as_long_as_retry_after_says(api: Api) -> None:
    api.expect(raw(503, Retry_After="1"), sandbox())
    async with client(api) as crablet:
        start = time.monotonic()
        await crablet.sandboxes.get("sbx_1")
    assert time.monotonic() - start >= 0.99


async def test_explains_an_answer_that_isnt_the_apis(api: Api) -> None:
    api.expect(raw(403, b"<html>"), raw(403, b"[]"))
    async with client(api) as crablet:
        for _ in range(2):
            with pytest.raises(ApiError, match="answered 403 Forbidden") as caught:
                await crablet.usage()
            assert caught.value.code is None


async def test_ignores_fields_it_doesnt_know(api: Api) -> None:
    usage = {
        "since": "2026-12-01T00:00:00.000Z",
        "vcpuSeconds": 1.5,
        "memoryGbSeconds": 3,
        "storageGbSeconds": 0,
        "egressBytes": None,
        "starts": 1,
        "sandboxes": [{"id": "sbx_1", "name": None, "vcpuSeconds": 1.5, "memoryGbSeconds": 3}],
        "pageSize": 25,
        "total": 1,
    }
    api.expect(answers("Usage", usage))
    async with client(api) as crablet:
        found = await crablet.usage()
    assert found.since.isoformat() == "2026-12-01T00:00:00+00:00"
    assert found.egress_bytes is None
    assert found.sandboxes[0].vcpu_seconds == 1.5
