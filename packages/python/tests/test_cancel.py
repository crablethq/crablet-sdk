"""What happens to a command when the program stops waiting for it."""

from __future__ import annotations

import asyncio
import time

import pytest
from server import COMMAND, Api, Handler, answers, events, start, started

from crablet import AsyncCrablet, Crablet

pytestmark = pytest.mark.anyio


def slowly_started(handler: Handler) -> None:
    time.sleep(0.2)
    started(handler)


async def test_cancelling_stops_the_command(api: Api) -> None:
    api.expect(started, events("", stays=1), answers("Command", COMMAND))
    async with AsyncCrablet(api_key="crb_test", base_url=api.url) as crablet:
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(crablet.sandbox("sbx_1").run("sleep 60"), 0.2)
    assert api.seen[-1] == "POST /v1/sandboxes/sbx_1/execs/exec_1/kill"


async def test_cancelling_stops_a_command_that_is_only_starting(api: Api) -> None:
    api.expect(slowly_started, answers("Command", COMMAND))
    async with AsyncCrablet(api_key="crb_test", base_url=api.url) as crablet:
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(crablet.sandbox("sbx_1").run("sleep 60"), 0.05)
    assert api.seen[-1] == "POST /v1/sandboxes/sbx_1/execs/exec_1/kill"


async def test_cancelling_stops_a_command_that_it_follows(api: Api) -> None:
    api.expect(events(start(), stays=1), answers("Command", COMMAND))
    async with AsyncCrablet(api_key="crb_test", base_url=api.url) as crablet:
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(crablet.sandbox("sbx_1").run("sleep 60"), 0.2)
    assert api.seen == [
        "POST /v1/sandboxes/sbx_1/exec",
        "POST /v1/sandboxes/sbx_1/execs/exec_1/kill",
    ]


def test_ctrl_c_stops_the_command(api: Api) -> None:
    def interrupt(_: str) -> None:
        raise KeyboardInterrupt

    api.expect(
        started,
        events('id: 2-0\nevent: stdout\ndata: {"text": "a"}\n\n', stays=0.2),
        answers("Command", COMMAND),
    )
    with Crablet(api_key="crb_test", base_url=api.url) as crablet:
        with pytest.raises(KeyboardInterrupt):
            crablet.sandbox("sbx_1").run("sleep 60", on_stdout=interrupt)
    assert api.seen[-1] == "POST /v1/sandboxes/sbx_1/execs/exec_1/kill"
