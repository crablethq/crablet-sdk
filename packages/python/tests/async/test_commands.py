from __future__ import annotations

import pytest
from server import (
    COMMAND,
    Api,
    answers,
    end,
    events,
    failure,
    hang_up,
    keepalives,
    out,
    start,
    started,
)

from crablet import (
    AsyncCrablet,
    CommandEnd,
    CommandLostError,
    CommandOutput,
    CommandResult,
    CommandTimeoutError,
    ConnectionError,
)

pytestmark = pytest.mark.anyio


def client(api: Api, max_retries: int = 2) -> AsyncCrablet:
    return AsyncCrablet(api_key="crb_test", base_url=api.url, max_retries=max_retries)


async def test_runs_a_command(api: Api) -> None:
    api.expect(started, events(out("2-0", "a\n") + out("4-0", "b\n", "stderr") + end(exit_code=3)))
    printed: list[str] = []
    async with client(api) as crablet:
        result = await crablet.sandbox("sbx_1").run(
            "make", cwd="/workspace", env={"CI": "1"}, on_stdout=printed.append
        )
    assert result == CommandResult(3, "a\n", "b\n")
    assert printed == ["a\n"]
    assert api.requests[0].json == {
        "command": "make",
        "cwd": "/workspace",
        "env": {"CI": "1"},
        "detach": True,
    }


async def test_runs_a_command_in_one_request(api: Api) -> None:
    api.expect(events(start() + out("2-0", "a\n") + out("4-0", "b\n", "stderr") + end()))
    async with client(api) as crablet:
        result = await crablet.sandbox("sbx_1").run("make")
    assert result == CommandResult(0, "a\n", "b\n")
    assert api.seen == ["POST /v1/sandboxes/sbx_1/exec"]
    assert api.requests[0].headers["accept"] == "text/event-stream"


async def test_carries_on_by_the_commands_id(api: Api) -> None:
    api.expect(
        events(start() + out("2-0", "a\n"), breaks=True),
        events(out("4-0", "b\n") + end()),
    )
    async with client(api) as crablet:
        result = await crablet.sandbox("sbx_1").run("make")
    assert result.stdout == "a\nb\n"
    assert api.seen[1] == "GET /v1/sandboxes/sbx_1/execs/exec_1/stream"
    assert api.requests[1].headers["last-event-id"] == "2-0"


async def test_never_runs_a_command_twice(api: Api) -> None:
    for answer in (events(""), events("", breaks=True), hang_up):
        api.expect(answer)
        async with client(api) as crablet:
            with pytest.raises(ConnectionError):
                await crablet.sandbox("sbx_1").run("make")
    assert len(api.requests) == 3


async def test_notices_a_connection_that_went_silent(
    api: Api, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("crablet._async._command.SILENCE", 0.1)
    api.expect(events(start() + out("2-0", "a\n"), stays=1), events(end()))
    async with client(api) as crablet:
        result = await crablet.sandbox("sbx_1").run("make")
    assert result.stdout == "a\n"
    assert api.requests[1].headers["last-event-id"] == "2-0"


async def test_carries_on_where_the_connection_broke(api: Api) -> None:
    half = "id: 6-0\nevent: std"
    api.expect(
        events(out("2-0", "a\n") + out("4-0", "b\n") + half, breaks=True),
        # Ends cleanly, but without an `end` event.
        events(out("6-0", "c\n")),
        failure(502, "provider_error"),
        events(out("6-2", "!\n", "stderr") + end()),
    )
    async with client(api) as crablet:
        result = await crablet.sandbox("sbx_1").command("exec_1").wait()
    assert result == CommandResult(0, "a\nb\nc\n", "!\n")
    ids = [request.headers.get("last-event-id") for request in api.requests]
    assert ids == [None, "4-0", "6-0", "6-0"]


async def test_starts_behind_after(api: Api) -> None:
    api.expect(events(out("4-0", "b\n") + end()))
    async with client(api) as crablet:
        command = crablet.sandbox("sbx_1").command("exec_1")
        seen = [event async for event in command.stream(after="2-0")]
    assert seen == [CommandOutput("stdout", "b\n", "4-0"), CommandEnd("exited", 0)]
    assert api.requests[0].headers["last-event-id"] == "2-0"


async def test_gives_up_when_the_stream_keeps_breaking(api: Api) -> None:
    api.expect(events(""), events("", breaks=True))
    async with client(api, max_retries=1) as crablet:
        with pytest.raises(ConnectionError, match="cut off"):
            await crablet.sandbox("sbx_1").command("exec_1").wait()


async def test_says_when_it_was_lost(api: Api) -> None:
    api.expect(events(out("2-0", "so far") + end("lost", None)))
    async with client(api) as crablet:
        with pytest.raises(CommandLostError) as caught:
            await crablet.sandbox("sbx_1").command("exec_1").wait()
    assert caught.value.stdout == "so far"


async def test_stops_a_command_that_takes_too_long(api: Api) -> None:
    api.expect(started, events(end()))
    async with client(api) as crablet:
        # Fast enough.
        await crablet.sandbox("sbx_1").run("sleep 0", timeout=5)

    api.expect(
        started,
        events(out("2-0", "so far"), stays=0.4),
        answers("Command", {**COMMAND, "status": "running", "exitCode": None}),
        answers("Command", COMMAND),
        events(end(exit_code=137)),
    )
    async with client(api) as crablet:
        with pytest.raises(CommandTimeoutError, match="longer than") as caught:
            await crablet.sandbox("sbx_1").run("sleep 60", timeout=0.1)
    assert (caught.value.command_id, caught.value.stdout) == ("exec_1", "so far")
    kills = [request.json for request in api.requests if request.path.endswith("/kill")]
    assert kills == [{"signal": "SIGTERM"}, {"signal": "SIGKILL"}]


async def test_a_timeout_doesnt_wait_for_a_stream_that_never_ends(
    api: Api, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("crablet._io_async.GRACE", 0.1)
    api.expect(started, keepalives, answers("Command", COMMAND))
    async with client(api) as crablet:
        with pytest.raises(CommandTimeoutError):
            await crablet.sandbox("sbx_1").run("sleep 60", timeout=0.1)


async def test_kill_is_safe_to_repeat(api: Api) -> None:
    api.expect(hang_up, answers("Command", COMMAND))
    async with client(api) as crablet:
        info = await crablet.sandbox("sbx_1").command("exec_1").kill("SIGINT")
    assert info.exit_code == 143
