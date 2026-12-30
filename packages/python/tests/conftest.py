from __future__ import annotations

from collections.abc import Iterator

import pytest
from server import Api


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@pytest.fixture
def api() -> Iterator[Api]:
    with Api() as api:
        yield api


@pytest.fixture(autouse=True)
def no_long_waits(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("random.uniform", lambda a, b: 0.01)
    monkeypatch.setattr("crablet._async._sandbox.POLL", 0.01)
    monkeypatch.setattr("crablet._sync._sandbox.POLL", 0.01)
    monkeypatch.setattr("crablet._async._client.POLL", 0.01)
    monkeypatch.setattr("crablet._sync._client.POLL", 0.01)
