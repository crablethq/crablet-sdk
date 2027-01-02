# Crablet SDK for Python

[Crablet](https://crablet.dev) gives your agents their own sandbox in the cloud. This package creates sandboxes, runs commands in them and moves files in and out.

It needs Python 3.10 or newer, has types, and works with and without `asyncio`.

```bash
pip install crablet
```

## Run a command

Create an API key in the [dashboard](https://crablet.dev/dashboard/api-keys) and set it as `CRABLET_API_KEY`.

```python
from crablet import Crablet

crablet = Crablet()

with crablet.sandboxes.create() as sandbox:
    result = sandbox.run("python3 -c 'print(6 * 7)'")
    print(result.exit_code, result.stdout)  # 0 42
```

The sandbox is deleted at the end of the `with` block. Without one, call `sandbox.delete()` in a `finally`. A sandbox that you don't delete pauses after 10 minutes without use and is kept for 30 days; using it again, for example with `crablet.sandbox(id).run()`, resumes it, and what ran in it goes on. To have it deleted at a set time instead, create it with `timeout_seconds`.

A command that fails doesn't raise. Check `exit_code`.

## With asyncio

`AsyncCrablet` has the same methods. Await them:

```python
import asyncio

from crablet import AsyncCrablet


async def main() -> None:
    async with AsyncCrablet() as crablet:
        async with await crablet.sandboxes.create() as sandbox:
            results = await asyncio.gather(
                sandbox.run("npm run lint", cwd="/workspace/app"),
                sandbox.run("npm test", cwd="/workspace/app"),
            )
            print([result.exit_code for result in results])


asyncio.run(main())
```

Cancelling a task that waits in `run()` stops the command too.

## Watch the output, and stop in time

```python
result = sandbox.run(
    "npm ci && npm test",
    cwd="/workspace/app",
    env={"CI": "1"},
    on_stdout=lambda text: print(text, end=""),
    on_stderr=lambda text: print(text, end=""),
    timeout=300,
)
```

After `timeout` seconds the command is stopped, and `run()` raises `CommandTimeoutError`, which has the output so far.

## Leave a command running

```python
server = sandbox.start("npm run dev -- --host 0.0.0.0")

preview = sandbox.previews.open(3000, access="link")
print(preview.url)

# Later, or in another process:
command = crablet.sandbox(sandbox.id).command(server.id)
for event in command.stream():
    if event.type == "end":
        print("exited with", event.exit_code)
    else:
        print(event.type, event.text)
command.kill()
```

`stream()` starts at the beginning of the output and carries on by itself when the connection breaks. To continue in another process, pass the last event's `id` as `after`. `wait()` gives the exit code and all the output, and `get()` the status now.

`crablet.sandbox(id)` doesn't send a request. `crablet.sandboxes.get(id)` does, and gives you the sandbox's `info`.

## Files

```python
sandbox.files.write("/workspace/app.py", "print('hi')")
text = sandbox.files.read_text("/workspace/app.py")
data = sandbox.files.read("/workspace/chart.png")
```

Look around, and change what is there, anywhere on the disk:

```python
for file in sandbox.files.list("/workspace").entries:
    print(file.type, file.size, file.path)

sandbox.files.mkdir("/workspace/docs")
sandbox.files.move("/workspace/draft.md", "/workspace/docs/guide.md")
sandbox.files.delete("/workspace/node_modules", recursive=True)
```

`info()` describes one path. `move()` raises an `ApiError` with the code `file_exists` when something is already there, unless you pass `overwrite=True`.

For files that are too big for memory, `write()` takes an open file or an iterable of bytes, and `stream()` gives the file in pieces:

```python
with open("code.tgz", "rb") as archive:
    sandbox.files.write("/tmp/code.tgz", archive)
sandbox.run("tar -xzf /tmp/code.tgz")

with sandbox.files.stream("/workspace/video.mp4") as chunks, open("video.mp4", "wb") as video:
    for chunk in chunks:
        video.write(chunk)
```

## See what the machine is doing

```python
system = sandbox.system()
print(system.cpu.percent, system.memory.used_bytes, system.ports)

for process in system.processes:
    if "vite" in process.command:
        sandbox.kill_process(process.pid)
```

`system()` doesn't count as use, so you can watch a sandbox without keeping it from pausing. While it is paused, the call raises.

## Secrets and network rules

The sandbox can use a secret without ever seeing it, and reach only the hosts you list:

```python
import os

from crablet import Secret

sandbox = crablet.sandboxes.create(
    allowed_hosts=["registry.npmjs.org"],
    secrets=[
        Secret(
            host="api.github.com",
            header="Authorization",
            value=f"Bearer {os.environ['GITHUB_TOKEN']}",
        )
    ],
)
```

## Pause and go on

```python
sandbox.start("npm run dev")
sandbox.pause()  # keeps its files, its memory and its ID
sandbox.run("curl localhost:3000")  # resumes it first: the server still runs
```

`info.kept` says what a sandbox has from before: `memory`, or `files` if it couldn't keep its memory. Then start its servers again.

## Fork

```python
for i, copy in enumerate(sandbox.fork(count=3)):  # up to 100
    copy.start(f"./try-fix.sh {i}")
```

Every copy goes on from the same moment, with the files and the running programs of the first. The copies count toward your limit of running sandboxes. Forking ends the terminals of the first; its commands go on.

## Start with a repository

Name a Git repository, and the sandbox gets it, with its packages installed and its servers running. [Two scripts in it](https://docs.crablet.dev/guides/repositories) say how:

```python
sandbox = crablet.sandboxes.create(repo="https://github.com/acme/app")
repo = sandbox.info.repo
sandbox.command(repo.setup_exec_id).wait()
sandbox.run("npm test", cwd=repo.path)
```

## Snapshots

A snapshot keeps the files, to start new sandboxes from whenever you want:

```python
snapshot = sandbox.snapshot(name="dependencies installed")
copy = crablet.sandboxes.create(snapshot_id=snapshot.id)
```

You can also make one from a [Docker image](https://docs.crablet.dev/guides/snapshots#start-from-a-docker-image):

```python
made = crablet.snapshots.create_from_image("python:3.13-slim")
crablet.snapshots.wait_until_ready(made.id)
sandbox = crablet.sandboxes.create(snapshot_id=made.id)
```

## Terminal

The terminal needs one more package: `pip install 'crablet[terminal]'`.

```python
import sys

with sandbox.open_terminal(cols=120, rows=40) as terminal:
    terminal.write("ls\r")
    for output in terminal:
        sys.stdout.buffer.write(output)
    print(terminal.closed)
```

With `new=True`, you get a shell of its own, which ends with the connection. It takes `cwd` and `env`, and `terminal.exit_code` says how it ended.

## Errors

| Class                 | When                                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `ApiError`            | The API said no. `code` and `status` say [why](https://docs.crablet.dev/api-reference/errors), such as `sandbox_limit_reached` |
| `ConnectionError`     | The API couldn't be reached, or the connection broke                                                                           |
| `CommandTimeoutError` | The command took longer than `timeout`                                                                                         |
| `CommandLostError`    | The sandbox stopped before the command ended                                                                                   |
| `CrabletError`        | The class that all of these extend                                                                                             |

The SDK repeats a request that failed on the way or on the server, twice by default (`max_retries`), if that is safe. Creating or forking a sandbox, starting a command and taking a snapshot are never repeated.

## Options

```python
Crablet(
    api_key=None,  # default: CRABLET_API_KEY
    base_url=None,  # default: CRABLET_API_URL, or https://api.crablet.dev
    max_retries=2,
    user_agent=None,  # names your program
    headers=None,  # added to every request
    http_client=None,  # an httpx.Client to use instead of the SDK's own
)
```

A client keeps connections open. Close it with `crablet.close()`, or use it in a `with` block.

## Work on the SDK

Edit the async client in `src/crablet/_async` and its tests in `tests/async`. The sync ones are made from them:

```bash
uv sync --all-extras
uv run scripts/make_sync.py
uv run ruff format && uv run ruff check && uv run mypy && uv run pytest
```

The tests check every request and answer against [the OpenAPI description](https://github.com/crablethq/crablet-sdk/blob/main/openapi.yaml).
