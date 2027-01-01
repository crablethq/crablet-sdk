"""The SDK's types, compared with the OpenAPI description."""

from __future__ import annotations

import typing
from dataclasses import fields
from importlib.metadata import version
from typing import Any, Literal

import pytest
from server import SPEC

import crablet
from crablet._events import EventParser, ServerSentEvent
from crablet._types import camel

SCHEMAS = SPEC["components"]["schemas"]


def properties(schema: str) -> Any:
    return SCHEMAS[schema]["properties"]


@pytest.mark.parametrize(
    ("cls", "schema"),
    [
        (crablet.SandboxInfo, properties("Sandbox")),
        (crablet.NetworkRules, properties("NetworkRules")),
        (crablet.SecretRule, properties("NetworkRules")["secrets"]["items"]["properties"]),
        (crablet.SnapshotInfo, properties("Snapshot")),
        (crablet.SnapshotPage, properties("SnapshotList")),
        (crablet.SandboxPage, properties("SandboxList")),
        (crablet.CommandResult, properties("CommandResult")),
        (crablet.CommandInfo, properties("Command")),
        (crablet.Preview, properties("Preview")),
        (crablet.FileInfo, properties("FileInfo")),
        (crablet.DirectoryListing, properties("DirectoryListing")),
        (crablet.System, properties("System")),
        (crablet.Cpu, properties("System")["cpu"]["properties"]),
        (crablet.Space, properties("System")["memory"]["properties"]),
        (crablet.Space, properties("System")["disk"]["properties"]),
        (crablet.Process, properties("System")["processes"]["items"]["properties"]),
        (crablet.ListeningPort, properties("System")["ports"]["items"]["properties"]),
        (crablet.Usage, properties("Usage")),
        (crablet.SandboxUsage, properties("Usage")["sandboxes"]["items"]["properties"]),
    ],
)
def test_every_field_is_there(cls: Any, schema: dict[str, Any]) -> None:
    assert {camel(field.name) for field in fields(cls)} == set(schema)
    hints = typing.get_type_hints(cls)
    for field in fields(cls):
        described = schema[camel(field.name)]
        if "enum" in described:
            assert literals(hints[field.name]) == set(described["enum"]), field.name


def literals(hint: Any) -> set[object]:
    if hint is type(None):
        return {None}
    if typing.get_origin(hint) is Literal:
        return set(typing.get_args(hint))
    return set().union(*(literals(part) for part in typing.get_args(hint)))


def test_the_version() -> None:
    assert crablet.__version__ == version("crablet")


@pytest.mark.parametrize("newline", ["\n", "\r\n", "\r"])
def test_events_read_the_same_whatever_the_chunks(newline: str) -> None:
    text = ": keepalive\n\nid: 1\nevent: stdout\ndata: 🦀\ndata:two\n\ndata: x\n\n: "
    data = text.replace("\n", newline).encode()
    expected = [ServerSentEvent("1", "stdout", "🦀\ntwo"), ServerSentEvent("1", "message", "x")]
    assert list(EventParser().feed(data)) == expected
    parser = EventParser()
    assert [event for byte in data for event in parser.feed(bytes([byte]))] == expected
