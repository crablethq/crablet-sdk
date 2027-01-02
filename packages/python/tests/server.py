"""A stand-in for the API. It accepts and answers only what the OpenAPI
description allows."""

from __future__ import annotations

import json
import re
import socket
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import yaml
from jsonschema import Draft202012Validator

SPEC = yaml.safe_load((Path(__file__).parents[3] / "openapi.yaml").read_text())
KEY = "crb_test"

NOW = "2026-12-28T08:00:00.000Z"
SANDBOX: dict[str, Any] = {
    "id": "sbx_1",
    "name": None,
    "labels": {},
    "workspaceId": "ws_1",
    "image": "base",
    "size": "small",
    "user": "root",
    "status": "running",
    "timeoutSeconds": None,
    "idleTimeoutSeconds": 600,
    "createdAt": NOW,
    "expiresAt": None,
    "pausedAt": None,
    "stoppedAt": None,
    "stopReason": None,
    "managedBy": None,
    "snapshotId": None,
    "repo": None,
    "kept": None,
    "network": None,
}
SNAPSHOT = {
    "id": "snap_1",
    "name": "Ready",
    "sandboxId": "sbx_1",
    "contents": "files",
    "status": "ready",
    "failure": None,
    "fromImage": None,
    "image": "base",
    "size": "small",
    "user": "root",
    "sizeBytes": 1024,
    "createdAt": NOW,
    "expiresAt": "2027-01-27T08:00:00.000Z",
}
FILE = {
    "name": "app.py",
    "path": "/workspace/app.py",
    "type": "file",
    "size": 11,
    "mode": "0644",
    "modifiedAt": NOW,
    "linkTarget": None,
}
SYSTEM = {
    "cpu": {"count": 2, "percent": 12.5},
    "memory": {"totalBytes": 4096, "usedBytes": 1024},
    "disk": {"totalBytes": 8192, "usedBytes": 2048},
    "uptimeSeconds": 60,
    "processCount": 1,
    "processes": [
        {
            "pid": 42,
            "parentPid": 1,
            "user": "root",
            "command": "npm start",
            "cpuPercent": 25,
            "memoryBytes": 512,
            "startedAt": NOW,
        }
    ],
    "ports": [{"port": 3000, "localOnly": False, "pid": 42}],
}
COMMAND = {"execId": "exec_1", "status": "exited", "exitCode": 143, "stdout": "", "stderr": ""}


@dataclass
class Request:
    method: str
    path: str
    headers: dict[str, str]
    body: bytes

    @property
    def json(self) -> Any:
        return json.loads(self.body)

    def __str__(self) -> str:
        return f"{self.method} {self.path}"


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: Api

    def log_message(self, format: str, *args: object) -> None:
        pass

    def _handle(self) -> None:
        if self.headers.get("Transfer-Encoding") == "chunked":
            body = b""
            while size := int(self.rfile.readline(), 16):
                body += self.rfile.read(size)
                self.rfile.readline()
            self.rfile.readline()
        else:
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        headers = {name.lower(): value for name, value in self.headers.items()}
        request = Request(self.command, self.path, headers, body)
        self.server.requests.append(request)
        answer = self.server.answers.pop(0) if self.server.answers else None
        if answer is None:
            self.server.problems.append(f"Unexpected request: {request}")
            self.send_error(418)
            return
        if problem := check_request(request):
            self.server.problems.append(problem)
        answer(self)

    do_GET = do_POST = do_PUT = do_DELETE = _handle

    def reply(self, status: int, body: bytes, content_type: str, **headers: str) -> None:
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Type", content_type)
        for name, value in headers.items():
            self.send_header(name.replace("_", "-"), value)
        self.end_headers()
        self.wfile.write(body)

    def hang_up(self) -> None:
        self.close_connection = True
        self.connection.shutdown(socket.SHUT_RDWR)


Answer = Callable[[Handler], None]


class Api(ThreadingHTTPServer):
    """Gives the nth request the nth answer."""

    daemon_threads = True

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), Handler)
        self.answers: list[Answer] = []
        self.requests: list[Request] = []
        self.problems: list[str] = []
        self.url = f"http://127.0.0.1:{self.server_address[1]}"

    def handle_error(self, request: Any, client_address: Any) -> None:
        pass  # The client hung up.

    def __enter__(self) -> Api:
        threading.Thread(target=self.serve_forever, args=(0.01,), daemon=True).start()
        return self

    def __exit__(self, *_: object) -> None:
        self.shutdown()
        self.server_close()
        assert self.problems == []

    def expect(self, *answers: Answer) -> None:
        self.answers.extend(answers)

    @property
    def seen(self) -> list[str]:
        return [str(request) for request in self.requests]


def operation(method: str, path: str) -> Any:
    for template, operations in SPEC["paths"].items():
        pattern = re.sub(r"\\\{\w+\\\}", "[^/]+", re.escape(template))
        if re.fullmatch(pattern, urlsplit(path).path):
            return operations.get(method.lower())
    return None


def validate(schema: Any, value: Any) -> str | None:
    schema = {**schema, "components": SPEC["components"]}
    error = next(iter(Draft202012Validator(schema).iter_errors(value)), None)
    return f"{error.json_path}: {error.message}" if error else None


def check_request(request: Request) -> str | None:
    if urlsplit(request.path).path.endswith("/terminal"):
        return None  # A WebSocket, which OpenAPI can't describe.
    documented = operation(request.method, request.path)
    if not documented:
        return f"{request} isn't documented"
    content = documented.get("requestBody", {}).get("content", {})
    if "application/json" in content and request.body:
        problem = validate(content["application/json"]["schema"], request.json)
        return problem and f"{request}: {problem}"
    return None


def answers(schema: str, value: Any, status: int = 200) -> Answer:
    """Answers with JSON that must fit one of the description's schemas."""
    problem = validate({"$ref": f"#/components/schemas/{schema}"}, value)
    assert problem is None, problem
    body = json.dumps(value).encode()
    return lambda handler: handler.reply(status, body, "application/json")


def sandbox(**changes: Any) -> Answer:
    return answers("Sandbox", {**SANDBOX, **changes})


def failure(status: int, code: str) -> Answer:
    return answers("Error", {"error": {"code": code, "message": f"It is {code}"}}, status)


def raw(status: int, body: bytes = b"", **headers: str) -> Answer:
    return lambda handler: handler.reply(status, body, "text/html", **headers)


def hang_up(handler: Handler) -> None:
    handler.hang_up()


def started(handler: Handler) -> None:
    raw(202, b'{"execId": "exec_1"}')(handler)


def events(text: str, *, breaks: bool = False, stays: float = 0) -> Answer:
    """Sends this much of a stream, and then ends it cleanly, unless it breaks.
    First it stays open for that many seconds, or until the client is gone."""

    def answer(handler: Handler) -> None:
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.send_header("Transfer-Encoding", "chunked")
        handler.end_headers()
        data = text.encode()
        if data:
            handler.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
        time.sleep(stays)
        if breaks:
            handler.hang_up()
        else:
            handler.wfile.write(b"0\r\n\r\n")

    return answer


def keepalives(handler: Handler) -> None:
    """A stream that never says anything, until the client is gone."""
    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream")
    handler.end_headers()
    while True:
        handler.wfile.write(b": keepalive\n\n")
        time.sleep(0.02)


def out(id: str, text: str, event: str = "stdout") -> str:
    return f"id: {id}\nevent: {event}\ndata: {json.dumps({'text': text})}\n\n"


def start() -> str:
    return 'event: start\ndata: {"execId": "exec_1"}\n\n'


def end(status: str = "exited", exit_code: int | None = 0) -> str:
    data = json.dumps({"execId": "exec_1", "status": status, "exitCode": exit_code})
    return f"event: end\ndata: {data}\n\n"
