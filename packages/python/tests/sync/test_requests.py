# Made from tests/async/test_requests.py by scripts/make_sync.py. Edit that instead.
from __future__ import annotations

import io
import pickle
import time
from collections.abc import Awaitable, Callable

import pytest
from server import Api, answers, failure, hang_up, raw, sandbox

from crablet import ApiError, ConnectionError, Crablet, CrabletError, __version__


def client(api: Api, max_retries: int = 2) -> Crablet:
    return Crablet(api_key="crb_test", base_url=api.url, max_retries=max_retries)


def test_sends_the_key_and_who_is_asking(api: Api) -> None:
    api.expect(sandbox())
    with Crablet(
        api_key="crb_test", base_url=api.url, user_agent="mine/1.2", headers={"X-Extra": "yes"}
    ) as crablet:
        crablet.sandboxes.get("sbx_1")
    headers = api.requests[0].headers
    assert headers["authorization"] == "Bearer crb_test"
    assert headers["user-agent"] == f"mine/1.2 crablet-sdk-python/{__version__}"
    assert headers["x-extra"] == "yes"


def test_an_odd_id_cant_send_it_elsewhere(api: Api) -> None:
    api.expect(sandbox())
    with client(api) as crablet:
        crablet.sandbox("../usage?x=").get()
    assert api.seen == ["GET /v1/sandboxes/..%2Fusage%3Fx%3D"]


def test_reads_the_environment(api: Api, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CRABLET_API_KEY", raising=False)
    with pytest.raises(CrabletError, match="CRABLET_API_KEY"):
        Crablet()
    monkeypatch.setenv("CRABLET_API_KEY", "crb_env")
    monkeypatch.setenv("CRABLET_API_URL", f"{api.url}/")
    api.expect(sandbox())
    with Crablet() as crablet:
        crablet.sandboxes.get("sbx_1")
    assert api.seen == ["GET /v1/sandboxes/sbx_1"]
    assert api.requests[0].headers["authorization"] == "Bearer crb_env"


def test_never_shows_the_key(api: Api) -> None:
    api.expect(sandbox())
    with client(api) as crablet:
        found = crablet.sandboxes.get("sbx_1")
        shown = repr([crablet, crablet.sandboxes, found, found.command("exec_1"), found.files])
    assert "crb_test" not in shown


def test_repeats_what_is_safe_to_repeat(api: Api) -> None:
    api.expect(hang_up, failure(502, "provider_error"), sandbox())
    with client(api) as crablet:
        assert (crablet.sandboxes.get("sbx_1")).id == "sbx_1"
    assert len(api.requests) == 3


def test_gives_up_after_max_retries(api: Api) -> None:
    api.expect(raw(500), raw(500))
    with client(api, max_retries=1) as crablet:
        with pytest.raises(ApiError) as caught:
            crablet.usage()
    assert caught.value.status == 500


@pytest.mark.parametrize(
    "call",
    [
        lambda crablet: crablet.sandboxes.create(),
        lambda crablet: crablet.sandbox("sbx_1").start("ls"),
        lambda crablet: crablet.sandbox("sbx_1").snapshot(),
    ],
)
def test_never_repeats_what_isnt(api: Api, call: Callable[[Crablet], Awaitable[object]]) -> None:
    api.expect(hang_up)
    with client(api) as crablet:
        with pytest.raises(ConnectionError):
            call(crablet)
    assert len(api.requests) == 1


def test_doesnt_repeat_a_reached_limit(api: Api) -> None:
    api.expect(failure(429, "sandbox_limit_reached"))
    with client(api) as crablet:
        with pytest.raises(ApiError, match="It is sandbox_limit_reached") as caught:
            crablet.sandbox("sbx_1").resume()
    assert (caught.value.status, caught.value.code) == (429, "sandbox_limit_reached")
    copy = pickle.loads(pickle.dumps(caught.value))
    assert (copy.status, copy.code, str(copy)) == (429, "sandbox_limit_reached", str(caught.value))


def test_repeats_an_upload_of_bytes_but_not_of_a_stream(api: Api) -> None:
    api.expect(hang_up, raw(200, b'{"path": "/a", "size": 1}'), hang_up)
    with client(api) as crablet:
        files = crablet.sandbox("sbx_1").files
        assert (files.write("/a", "x")).size == 1
        with pytest.raises(ConnectionError):
            files.write("/a", io.BytesIO(b"x"))
    assert len(api.requests) == 3


def test_waits_as_long_as_retry_after_says(api: Api) -> None:
    api.expect(raw(503, Retry_After="1"), sandbox())
    with client(api) as crablet:
        start = time.monotonic()
        crablet.sandboxes.get("sbx_1")
    assert time.monotonic() - start >= 0.99


def test_explains_an_answer_that_isnt_the_apis(api: Api) -> None:
    api.expect(raw(403, b"<html>"), raw(403, b"[]"))
    with client(api) as crablet:
        for _ in range(2):
            with pytest.raises(ApiError, match="answered 403 Forbidden") as caught:
                crablet.usage()
            assert caught.value.code is None


def test_ignores_fields_it_doesnt_know(api: Api) -> None:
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
    with client(api) as crablet:
        found = crablet.usage()
    assert found.since.isoformat() == "2026-12-01T00:00:00+00:00"
    assert found.egress_bytes is None
    assert found.sandboxes[0].vcpu_seconds == 1.5
