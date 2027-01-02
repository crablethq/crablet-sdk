# Crablet SDK for TypeScript

[Crablet](https://crablet.dev) gives your agents their own sandbox in the cloud. This package creates sandboxes, runs commands in them and moves files in and out.

It has no dependencies, and runs on Node.js 22 or newer, Bun, Deno and in Workers.

```bash
npm install @crablethq/sdk
```

## Run a command

Create an API key in the [dashboard](https://crablet.dev/dashboard/api-keys) and set it as `CRABLET_API_KEY`.

```ts
import { Crablet } from "@crablethq/sdk"

const crablet = new Crablet()

await using sandbox = await crablet.sandboxes.create()

const { exitCode, stdout } = await sandbox.run("python3 -c 'print(6 * 7)'")
console.log(exitCode, stdout) // 0 42
```

`await using` deletes the sandbox at the end of the block. It needs TypeScript or Node.js 24. Without it, call `sandbox.delete()` in a `finally`. A sandbox that you don't delete pauses after 10 minutes without use and is kept for 30 days; using it again, for example with `crablet.sandbox(id).run()`, resumes it, and what ran in it goes on. To have it deleted at a set time instead, create it with `timeoutSeconds`.

A command that fails doesn't throw. Check `exitCode`.

## Watch the output, and stop in time

```ts
const { exitCode } = await sandbox.run("npm ci && npm test", {
  cwd: "/workspace/app",
  env: { CI: "1" },
  onStdout: (text) => process.stdout.write(text),
  onStderr: (text) => process.stderr.write(text),
  // Stops the command too.
  signal: AbortSignal.timeout(5 * 60_000),
})
```

## Leave a command running

```ts
const server = await sandbox.start("npm run dev -- --host 0.0.0.0")

const preview = await sandbox.previews.open(3000, { access: "link" })
console.log(preview.url)

// Later, or in another process:
const command = crablet.sandbox(sandbox.id).command(server.id)
for await (const event of command.stream()) {
  if (event.type === "end") console.log("exited with", event.exitCode)
  else console.log(event.type, event.text)
}
await command.kill()
```

`stream()` starts at the beginning of the output and carries on by itself when the connection breaks. To continue in another process, pass the last event's `id` as `after`. `wait()` gives the exit code and all the output, and `get()` the status now.

`crablet.sandbox(id)` doesn't send a request. `crablet.sandboxes.get(id)` does, and gives you the sandbox's `info`.

## Files

```ts
await sandbox.files.write("/workspace/app.py", "print('hi')")
const text = await sandbox.files.readText("/workspace/app.py")
const bytes = await sandbox.files.read("/workspace/chart.png")
```

Look around, and change what is there, anywhere on the disk:

```ts
const { entries } = await sandbox.files.list("/workspace")
for (const file of entries) console.log(file.type, file.size, file.path)

await sandbox.files.mkdir("/workspace/docs")
await sandbox.files.move("/workspace/draft.md", "/workspace/docs/guide.md")
await sandbox.files.delete("/workspace/node_modules", { recursive: true })
```

`info()` describes one path. `move()` throws an `ApiError` with the code `file_exists` when something is already there, unless you pass `overwrite: true`.

For files that are too big for memory, `write()` takes a stream and `readStream()` gives one:

```ts
import { createReadStream, createWriteStream } from "node:fs"
import { pipeline } from "node:stream/promises"

await sandbox.files.write("/tmp/code.tgz", createReadStream("code.tgz"))
await sandbox.run("tar -xzf /tmp/code.tgz")

const { stream } = await sandbox.files.readStream("/workspace/video.mp4")
await pipeline(stream, createWriteStream("video.mp4"))
```

## See what the machine is doing

```ts
const { cpu, memory, processes, ports } = await sandbox.system()
console.log(cpu.percent, memory.usedBytes, ports)

const server = processes.find((process) => process.command.includes("vite"))
if (server) await sandbox.killProcess(server.pid)
```

`system()` doesn't count as use, so you can watch a sandbox without keeping it from pausing. While it is paused, the call throws.

## Secrets and network rules

The sandbox can use a secret without ever seeing it, and reach only the hosts you list:

```ts
const sandbox = await crablet.sandboxes.create({
  network: {
    allowedHosts: ["registry.npmjs.org"],
    secrets: [
      {
        host: "api.github.com",
        header: "Authorization",
        value: `Bearer ${process.env.GITHUB_TOKEN}`,
      },
    ],
  },
})
```

## Pause and go on

```ts
await sandbox.start("npm run dev")
await sandbox.pause() // keeps its files, its memory and its ID
await sandbox.run("curl localhost:3000") // resumes it first: the server still runs
```

`info.kept` says what a sandbox has from before: `memory`, or `files` if it couldn't keep its memory. Then start its servers again.

## Fork

```ts
const copies = await sandbox.fork({ count: 3 }) // up to 100
await Promise.all(copies.map((copy, i) => copy.run(`./try-fix.sh ${i}`)))
```

Every copy goes on from the same moment, with the files and the running programs of the first. The copies count toward your limit of running sandboxes. Forking ends the terminals and SSH connections of the first; its commands go on.

## Start with a repository

Name a Git repository, and the sandbox gets it, with its packages installed and its servers running. [Two scripts in it](https://docs.crablet.dev/guides/repositories) say how:

```ts
const sandbox = await crablet.sandboxes.create({
  repo: "https://github.com/acme/app",
})
const { path, setupExecId } = sandbox.info!.repo!
await sandbox.command(setupExecId).wait()
await sandbox.run("npm test", { cwd: path })
```

## Snapshots

A snapshot keeps the files, to start new sandboxes from whenever you want:

```ts
const snapshot = await sandbox.snapshot({ name: "dependencies installed" })
const copy = await crablet.sandboxes.create({ snapshotId: snapshot.id })
```

You can also make one from a [Docker image](https://docs.crablet.dev/guides/snapshots#start-from-a-docker-image):

```ts
const { id } = await crablet.snapshots.createFromImage("python:3.13-slim")
await crablet.snapshots.waitUntilReady(id)
const sandbox = await crablet.sandboxes.create({ snapshotId: id })
```

## Terminal

```ts
const terminal = await sandbox.openTerminal({ cols: 120, rows: 40 })
terminal.write("ls\r")
for await (const bytes of terminal.output) process.stdout.write(bytes)
console.log((await terminal.closed).reason)
```

With `new: true`, you get a shell of its own, which ends with the connection. It takes `cwd` and `env`, and `closed` has its `exitCode`.

This needs a `WebSocket` that can send headers, as in Node.js, Bun and Deno.

To use `ssh` or an editor, install the [`crablet` command](https://docs.crablet.dev/guides/ssh). It is made with `sandbox.connectSsh({ publicKey })`, which gives your own SSH client a stream to talk through.

## Errors

| Class              | When                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `ApiError`         | The API said no. `code` and `status` say [why](https://docs.crablet.dev/api-reference/errors), such as `sandbox_limit_reached` |
| `ConnectionError`  | The API couldn't be reached, or the connection broke                                                                           |
| `CommandLostError` | The sandbox stopped before the command ended                                                                                   |
| `CrabletError`     | The class that all of these extend                                                                                             |

An aborted call throws the signal's own reason.

The SDK repeats a request that failed on the way or on the server, twice by default (`maxRetries`), if that is safe. Creating or forking a sandbox, starting a command and taking a snapshot are never repeated.

## Options

```ts
new Crablet({
  apiKey, // default: CRABLET_API_KEY
  baseUrl, // default: CRABLET_API_URL, or https://api.crablet.dev
  maxRetries, // default: 2
  userAgent, // names your program
  headers, // added to every request
  fetch, // used instead of the global one
})
```
