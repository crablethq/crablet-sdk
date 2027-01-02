import { execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { text } from "node:stream/consumers"
import { beforeEach, describe, expect, onTestFinished, test } from "vitest"

import { browserCommand } from "../src/browser-login.ts"
import { selfCommand } from "../src/commands/ssh.ts"
import { API_KEY, FakeApi, LOGIN_KEY } from "./api.ts"

/** The source, or an executable made from it (scripts/build-executable.mjs). */
const [PROGRAM, ...FIRST] = process.env.CRABLET_EXECUTABLE
  ? [path.resolve(process.env.CRABLET_EXECUTABLE)]
  : [process.execPath, path.resolve(import.meta.dirname, "../src/main.ts")]

const NOT_THERE = `sbx_${"e".repeat(24)}`

let api: FakeApi
/** An empty folder here, for files and for the saved key. */
let here: string

beforeEach(async () => {
  api = await new FakeApi().listen()
  here = await mkdtemp(path.join(os.tmpdir(), "crablet-here-"))
  onTestFinished(() => rm(here, { recursive: true }))
})

interface Options {
  /** Null leaves it open. */
  stdin?: string | null
  env?: Record<string, string | undefined>
}

/** Starts the CLI, signed in unless `env` says otherwise. */
function spawnCli(args: string[], { stdin = "", env }: Options = {}) {
  const child = spawn(PROGRAM!, [...FIRST, ...args], {
    cwd: here,
    env: {
      PATH: process.env.PATH,
      HOME: here,
      XDG_CONFIG_HOME: path.join(here, "config"),
      CRABLET_API_URL: api.url,
      CRABLET_API_KEY: API_KEY,
      ...env,
    },
  })
  // It may end without reading it.
  child.stdin.on("error", () => {})
  if (stdin !== null) child.stdin.end(stdin)
  const ended = new Promise<number | null>((resolve) =>
    child.on("close", resolve)
  )
  return { child, ended }
}

/** Starts the CLI, and collects what it prints. */
function start(args: string[], options?: Options) {
  const { child, ended } = spawnCli(args, options)
  const output = Promise.all([text(child.stdout), text(child.stderr), ended])
  return {
    child,
    /** Resolves at the first output, when the command surely runs. */
    ready: new Promise((resolve) => child.stdout.once("data", resolve)),
    done: output.then(([stdout, stderr, exitCode]) => ({
      exitCode,
      stdout,
      stderr,
    })),
  }
}

const crablet = (args: string[], options?: Options) => start(args, options).done

/** Someone at a terminal, who types an answer when they see its question. */
async function atTerminal(
  args: string[],
  answers: [question: string, answer: string][],
  env: Record<string, string | undefined> = {}
) {
  const child = spawn(
    "python3",
    [
      "-c",
      "import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))",
      ...[PROGRAM!, ...FIRST, ...args],
    ],
    {
      cwd: here,
      env: {
        PATH: `${here}/bin:${process.env.PATH}`,
        HOME: here,
        XDG_CONFIG_HOME: path.join(here, "config"),
        CRABLET_API_URL: api.url,
        // Without a browser.
        SSH_TTY: "1",
        ...env,
      },
    }
  )
  onTestFinished(() => void child.kill())
  let output = ""
  let seen = 0
  const left = [...answers]
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    output += text
    const [next] = left
    const at = next ? output.indexOf(next[0], seen) : -1
    if (at < 0) return
    seen = at + next![0].length
    left.shift()
    // Once the terminal is ready to read it.
    setTimeout(() => child.stdin.write(next![1]), 100)
  })
  const [exitCode] = await once(child, "close")
  return { exitCode, output, unanswered: left }
}

/** Waits for a request, so a signal arrives at the right moment. */
const requested = (request: RegExp) =>
  expect
    .poll(() => api.requests.some((line) => request.test(line)), {
      timeout: 10_000,
      interval: 20,
    })
    .toBe(true)

const statuses = () => api.sandboxes.map(({ status }) => status)

describe("run", () => {
  test("prints the output, ends with the exit code and deletes the sandbox", async () => {
    expect(await crablet(["run", "echo out; echo err >&2; exit 3"])).toEqual({
      exitCode: 3,
      stdout: "out\n",
      stderr: "err\n",
    })
    expect(api.sandboxes).toMatchObject([
      { status: "stopped", input: { timeoutSeconds: 600 } },
    ])
  })

  test("takes the sandbox's options, and leaves the command's alone", async () => {
    const { stdout } = await crablet(
      [
        ...["run", "--size", "medium", "--timeout", "5m", "--name", "tests"],
        ...["--allow-host", "a.example", "--allow-host", "*.b.example"],
        ...["--secret", "api.example.com=TOKEN", "-e", "TOKEN", "-e", "A=1"],
        ...["echo", "--size", "a  b"],
      ],
      { env: { TOKEN: "t0ken" } }
    )
    expect(stdout).toBe("--size a  b\n")
    expect(api.sandboxes[0]!.input).toEqual({
      image: "base",
      size: "medium",
      timeoutSeconds: 300,
      name: "tests",
      network: {
        allowedHosts: ["a.example", "*.b.example"],
        secrets: [
          {
            host: "api.example.com",
            header: "Authorization",
            value: "Bearer t0ken",
            env: "TOKEN",
          },
        ],
      },
    })
    expect(api.commands[0]!.env).toEqual({ TOKEN: "t0ken", A: "1" })
  })

  test("--json prints one object, and still ends with the exit code", async () => {
    const { exitCode, stdout, stderr } = await crablet([
      "run",
      "--json",
      "echo out; echo err >&2; exit 4",
    ])
    expect(exitCode).toBe(4)
    expect(stderr).toBe("")
    expect(JSON.parse(stdout)).toEqual({
      sandboxId: api.sandboxes[0]!.id,
      exitCode: 4,
      stdout: "out\n",
      stderr: "err\n",
    })
  })

  test("--keep leaves the sandbox, and says which one", async () => {
    const { stderr } = await crablet(["run", "--keep", "true"])
    expect(statuses()).toEqual(["running"])
    expect(stderr).toContain(`Kept ${api.sandboxes[0]!.id}`)
  })

  test("--upload copies a folder, without what git ignores", async () => {
    execFileSync("git", ["init", "-q", here])
    await writeFile(path.join(here, ".gitignore"), "ignored\n")
    await writeFile(path.join(here, "ignored"), "")
    await writeFile(path.join(here, "it's here"), "")
    expect(
      await crablet(["run", "--upload", ".", "--gitignore", "ls -A"])
    ).toEqual({ exitCode: 0, stdout: ".gitignore\nit's here\n", stderr: "" })
  })

  test("Ctrl-C goes to the command first", async () => {
    const { child, ready, done } = start([
      "run",
      "trap 'echo cleaned up; exit 5' INT; echo ready; while :; do sleep 0.05; done",
    ])
    await ready
    child.kill("SIGINT")
    expect(await done).toMatchObject({
      exitCode: 5,
      stdout: "ready\ncleaned up\n",
    })
    expect(statuses()).toEqual(["stopped"])
  })

  test("a second Ctrl-C deletes the sandbox", async () => {
    const { child, ready, done } = start([
      "run",
      "trap '' INT; echo ready; while :; do sleep 0.05; done",
    ])
    await ready
    child.kill("SIGINT")
    await requested(/\/kill$/)
    child.kill("SIGINT")
    expect((await done).exitCode).toBe(130)
    expect(statuses()).toEqual(["stopped"])
  })

  test("deletes a sandbox that was still starting when it was stopped", async () => {
    api.createMs = 500
    const { child, done } = start(["run", "echo never"])
    await requested(/^POST/)
    child.kill("SIGTERM")
    expect(await done).toMatchObject({ exitCode: 143, stdout: "" })
    expect(statuses()).toEqual(["stopped"])
  })

  test("deletes the sandbox when the reader leaves, as in run | head", async () => {
    const { child, ended } = spawnCli([
      "run",
      "while sleep 0.05; do echo line; done",
    ])
    child.stdout.once("data", () => child.stdout.destroy())
    expect(await ended).toBe(141)
    expect(statuses()).toEqual(["stopped"])
  })

  test("says that the sandbox reached its timeout", async () => {
    const { ready, done } = start(["run", "echo ready; sleep 30"])
    await ready
    api.expire(api.sandboxes[0]!)
    expect(await done).toMatchObject({
      exitCode: 125,
      stderr: expect.stringContaining("reached its timeout"),
    })
  })

  test("lets a sandbox that it keeps pause, instead of giving it an end", async () => {
    const { stderr } = await crablet(["run", "--keep", "true"])
    expect(stderr).toContain("pauses after 10m without use")
    await crablet(["run", "--idle-timeout", "5m", "true"])
    expect(api.sandboxes).toMatchObject([
      { status: "running", input: { image: "base", size: "small" } },
      { status: "stopped", input: { idleTimeoutSeconds: 300 } },
    ])
    await crablet(["run", "--idle-timeout", "never", "true"])
    expect(api.sandboxes[2]?.input.idleTimeoutSeconds).toBe(0)
    for (const { input } of api.sandboxes)
      expect(input).not.toHaveProperty("timeoutSeconds")
  })

  test("starts nothing when an option is wrong", async () => {
    const results = await Promise.all(
      [
        ["--timeout", "soon", "ls"],
        ["--label", "web", "ls"],
        ["--size", "huge", "ls"],
        ["--upload", "nowhere", "ls"],
        ["-e", "NOT_SET", "ls"],
        ["--no-internet", "--allow-host", "a.example", "ls"],
        [],
      ].map((args) => crablet(["run", ...args]))
    )
    expect(results.map(({ exitCode }) => exitCode)).toEqual(
      results.map(() => 125)
    )
    expect(api.requests).toEqual([])
  })
})

describe("exec", () => {
  test("takes its options before or after the sandbox", async () => {
    const { id } = api.add()
    const command = ["sh", "-c", "echo $A $0", "-e"]
    for (const args of [
      [id, "-e", "A=1", "--", ...command],
      ["-e", "A=1", id, ...command],
    ])
      expect(await crablet(["exec", ...args])).toEqual({
        exitCode: 0,
        stdout: "1 -e\n",
        stderr: "",
      })
  })

  test("--stdin gives the command what is on stdin", async () => {
    const { id } = api.add()
    const { stdout } = await crablet(["exec", id, "-i", "cat; exit"], {
      stdin: "héllo\n",
    })
    expect(stdout).toBe("héllo\n")
    expect(await readdir(api.path("/tmp"))).toEqual([])
  })

  test("--stdin can be stopped while it waits for more", async () => {
    const { child, done } = start(["run", "-i", "cat"], { stdin: null })
    await requested(/^POST/)
    // Until the answer is there, and it reads.
    await new Promise((resolve) => setTimeout(resolve, 300))
    child.kill("SIGINT")
    expect((await done).exitCode).toBe(130)
    expect(statuses()).toEqual(["stopped"])
  })

  test("--detach prints an ID that logs --follow takes", async () => {
    const { id } = api.add()
    const { stdout } = await crablet(["exec", id, "-d", "echo late; exit 6"])
    expect(stdout).toBe("exec_1\n")
    expect(await crablet(["logs", "-f", id, "exec_1"])).toMatchObject({
      exitCode: 6,
      stdout: "late\n",
    })
  })

  test("stops the command when it is stopped itself", async () => {
    const { id } = api.add()
    const { child, ready, done } = start(["exec", id, "echo ready; sleep 30"])
    await ready
    child.kill("SIGTERM")
    expect((await done).exitCode).toBe(143)
    expect(statuses()).toEqual(["running"])
  })

  test("fails with 125 when Crablet does", async () => {
    expect(await crablet(["exec", NOT_THERE, "ls"])).toMatchObject({
      exitCode: 125,
      stderr: expect.stringContaining("not_found"),
    })
  })
})

describe("cp", () => {
  test("copies a folder there and back", async () => {
    const { id } = api.add()
    await mkdir(path.join(here, "app/bin"), { recursive: true })
    await writeFile(path.join(here, "app/bin/run"), "#!/bin/sh\n")
    await chmod(path.join(here, "app/bin/run"), 0o755)

    // Into the folder that exists, and with its mode.
    expect(await crablet(["cp", "app", `${id}:`])).toMatchObject({
      exitCode: 0,
      stderr: "",
    })
    const there = await stat(api.path("/workspace/app/bin/run"))
    expect(there.mode & 0o777).toBe(0o755)

    // What is in the folder. The one here stays as private as it was.
    await mkdir(path.join(here, "private"), { mode: 0o700 })
    await crablet(["cp", `${id}:app/.`, "private"])
    expect(await readdir(path.join(here, "private"))).toEqual(["bin"])
    expect((await stat(path.join(here, "private"))).mode & 0o777).toBe(0o700)

    // Under a new name.
    await crablet(["cp", `${id}:app`, "new"])
    expect(await readdir(path.join(here, "new"))).toEqual(["bin"])
    expect(await readdir(api.path("/tmp"))).toEqual([])
  })

  test("copies a file into a folder, or under a new name", async () => {
    const { id } = api.add()
    await writeFile(path.join(here, "a.txt"), "a")
    await crablet(["cp", "a.txt", `${id}:`])
    await crablet(["cp", "a.txt", `${id}:deep/b.txt`])
    expect(await readFile(api.path("/workspace/a.txt"), "utf8")).toBe("a")
    expect(await readFile(api.path("/workspace/deep/b.txt"), "utf8")).toBe("a")
    await crablet(["cp", `${id}:deep/b.txt`, "."])
    expect(await readFile(path.join(here, "b.txt"), "utf8")).toBe("a")
  })

  test("sends a big file in pieces", async () => {
    const { id } = api.add()
    const bytes = randomBytes(70 * 1024 * 1024)
    await writeFile(path.join(here, "big"), bytes)
    await crablet(["cp", "big", `${id}:big`])
    expect(bytes.equals(await readFile(api.path("/workspace/big")))).toBe(true)
    const uploads = api.requests.filter((line) => line.startsWith("PUT"))
    expect(uploads).toHaveLength(3)
    expect(await readdir(api.path("/tmp"))).toEqual([])
    // 2 seconds, but over 20 on a Mac of GitHub's that has just started.
  }, 60_000)

  test("reads stdin and writes stdout", async () => {
    const { id } = api.add()
    await crablet(["cp", "-", `${id}:note`], { stdin: "héllo" })
    expect((await crablet(["cp", `${id}:note`, "-"])).stdout).toBe("héllo")
  })

  test("says what is wrong", async () => {
    const { id } = api.add()
    for (const [from, to, message] of [
      ["nowhere", `${id}:`, "There is no file nowhere"],
      [`${id}:nowhere`, ".", "There is no /workspace/nowhere"],
      ["a", "b", "has to be in a sandbox"],
      [`${id}:a`, `${id}:b`, "has to be here"],
    ] as const)
      expect(await crablet(["cp", from, to])).toMatchObject({
        exitCode: 1,
        stderr: expect.stringContaining(message),
      })
  })
})

describe("file", () => {
  test("knows the home folder of the sandbox's user", async () => {
    for (const user of ["root", "ubuntu"]) {
      const { id } = api.add({ user })
      const { stderr } = await crablet(["cp", `${id}:~/notes.md`, "."])
      const home = user === "root" ? "/root" : "/home/ubuntu"
      expect(stderr).toContain(`There is no ${home}/notes.md`)
    }
  })

  test("lists, prints, creates, moves and deletes", async () => {
    const { id } = api.add()
    await writeFile(api.path("/workspace/a.txt"), "hello")
    await crablet(["file", "mkdir", `${id}:docs/old`])

    const lines = (await crablet(["file", "ls", id])).stdout.split("\n")
    expect(lines[0]).toMatch(/^MODE +SIZE +MODIFIED +NAME$/)
    expect(lines[1]).toMatch(/^0\d{3} +5 B .* a\.txt$/)
    expect(lines[2]).toMatch(/^0\d{3} +- .* docs\/$/)
    const one = await crablet(["file", "list", `${id}:a.txt`, "--json"])
    expect(JSON.parse(one.stdout).entries).toMatchObject([{ size: 5 }])
    expect((await crablet(["file", "cat", `${id}:a.txt`])).stdout).toBe("hello")

    // Into a folder, and then under a new name.
    await crablet(["file", "mv", `${id}:a.txt`, "docs/"])
    await crablet(["file", "mv", `${id}:docs/a.txt`, `${id}:/workspace/b.txt`])
    expect(await readdir(api.path("/workspace"))).toEqual(["b.txt", "docs"])

    await writeFile(api.path("/workspace/c.txt"), "c")
    const move = ["file", "mv", `${id}:c.txt`, "b.txt"]
    expect(await crablet(move)).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("--overwrite"),
    })
    expect((await crablet([...move, "--overwrite"])).exitCode).toBe(0)

    await crablet(["file", "rm", "-r", `${id}:docs`, `${id}:b.txt`])
    expect(await readdir(api.path("/workspace"))).toEqual([])
  })

  test("needs paths in one sandbox", async () => {
    const [one, two] = [api.add().id, api.add().id]
    expect(await crablet(["file", "rm", `${one}:a`, "b"])).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining('"b" doesn\'t say which sandbox'),
    })
    expect(
      (await crablet(["file", "mv", `${one}:a`, `${two}:a`])).stderr
    ).toMatch("same sandbox")
    expect(api.requests).toEqual([])
  })
})

test("top shows the machine, and kill takes a PID", async () => {
  const { id } = api.add()
  const { stdout } = await crablet(["top", id])
  expect(stdout).toMatch(/^CPU: +12% of 2 vCPU$/m)
  expect(stdout).toMatch(/^Memory: +1\.2 GB of 4\.0 GB$/m)
  expect(stdout).toMatch(/^Ports: +3000, 5432 \(localhost only\)$/m)
  expect(stdout).toMatch(/^42 +root +24\.8% +90\.0 MB +npm start$/m)
  const killed = await crablet(["kill", id, "42", "-s", "SIGKILL"])
  expect(killed.exitCode).toBe(0)
  expect(api.killed).toEqual([["42", "SIGKILL"]])
})

describe("shell", () => {
  test("goes on from the line of the cursor, and asks for it first", async () => {
    const { id } = api.add()
    const { exitCode, output, unanswered } = await atTerminal(
      ["shell", id],
      [
        // What someone typed meanwhile is for the shell.
        ["\x1b[6n", "ls;\x1b[7;1R"],
        ["$ ", "exit\r"],
      ],
      { CRABLET_API_KEY: API_KEY }
    )
    expect({ exitCode, unanswered }).toEqual({ exitCode: 0, unanswered: [] })
    expect(api.terminalQueries).toEqual(["?cols=80&rows=24&row=7"])
    expect(api.typed).toBe("ls;exit\r")
    expect(output).toContain("The shell ended. The sandbox still runs.")
  })

  test("opens in a terminal that doesn't say where its cursor is", async () => {
    const { id } = api.add()
    const { exitCode } = await atTerminal(["shell", id], [["$ ", "exit\r"]], {
      CRABLET_API_KEY: API_KEY,
    })
    expect(exitCode).toBe(0)
    expect(api.terminalQueries).toEqual(["?cols=80&rows=24&row=1"])
  })
})

describe("ssh", () => {
  const sshFile = (name: string) =>
    readFile(path.join(here, "config/crablet/ssh", name), "utf8")

  test("the proxy joins ssh to the sandbox that the host names", async () => {
    const { id } = api.add({ name: "My app!" })
    api.add({ name: "other" })
    let publicKey: string | null = null
    api.ssh = (socket, key) => {
      publicKey = key
      socket.send(Buffer.from("SSH-2.0-server\r\n"))
      socket.on("message", (data) => {
        socket.send(data)
        socket.close(1000)
      })
    }
    for (const host of ["my-app.crablet", `${id}.crablet`, "sbx_1f.crablet"]) {
      // ssh keeps it open.
      const { child, done } = start(["ssh-proxy", host], { stdin: null })
      child.stdin.write("SSH-2.0-client\r\n")
      expect(await done).toEqual({
        exitCode: 0,
        stdout: "SSH-2.0-server\r\nSSH-2.0-client\r\n",
        stderr: "",
      })
    }
    // Nor is it an error when ssh is the one to end it.
    api.ssh = () => {}
    expect(await crablet(["ssh-proxy", "my-app.crablet"])).toMatchObject({
      exitCode: 0,
      stderr: "",
    })
    expect(`${publicKey}\n`).toBe(await sshFile("id_ed25519.pub"))
    expect(
      (await stat(path.join(here, "config/crablet/ssh/id_ed25519"))).mode &
        0o777
    ).toBe(0o600)
  })

  test("an app's connection doesn't resume the sandbox", async () => {
    const { id } = api.add({ name: "web" })
    api.ssh = (socket) => socket.close(1000)
    for (const host of ["web.app.crablet", "web.crablet"])
      expect(await crablet(["ssh-proxy", host])).toMatchObject({ exitCode: 0 })
    expect(api.sshQueries.map((query) => query.get("background"))).toEqual([
      "true",
      null,
    ])

    api.sandboxes[0]!.status = "paused"
    const { exitCode, stderr } = await crablet([
      "ssh-proxy",
      `${id}.app.crablet`,
    ])
    expect(exitCode).toBe(1)
    expect(stderr).toContain(`crablet resume ${id}`)
    expect(statuses()).toEqual(["paused"])
  })

  test("asks the API only once about a deleted sandbox", async () => {
    const { id } = api.add({}, "stopped")
    const connect = async (host: string) => {
      api.requests.length = 0
      const { exitCode, stderr } = await crablet(["ssh-proxy", host])
      expect(exitCode).toBe(1)
      return { stderr, requests: api.requests.length }
    }
    const first = await connect(`${id}.crablet`)
    expect(first.stderr).toContain(`Sandbox ${id} was deleted`)
    expect(first.requests).toBeGreaterThan(0)
    for (const host of [`${id}.crablet`, `${id}.app.crablet`])
      expect(await connect(host)).toEqual({ ...first, requests: 0 })
  })

  test("asks again about a sandbox that was only starting", async () => {
    const sandbox = api.add({}, "creating")
    const host = `${sandbox.id}.crablet`
    expect(await crablet(["ssh-proxy", host])).toMatchObject({ exitCode: 1 })
    sandbox.status = "running"
    api.ssh = (socket) => socket.close(1000)
    expect(await crablet(["ssh-proxy", host])).toMatchObject({ exitCode: 0 })
  })

  test("the proxy says why it can't connect", async () => {
    api.add({ name: "web" })
    for (const [code, reason, message] of [
      [4000, "This sandbox has no SSH server", "This sandbox has no SSH"],
      [1001, "", "The sandbox paused or stopped"],
      [1011, "", "broke off"],
    ] as const) {
      api.ssh = (socket) => socket.close(code, reason)
      const { exitCode, stderr } = await crablet(["ssh-proxy", "web.crablet"])
      expect(exitCode).toBe(1)
      expect(stderr).toContain(message)
    }
    for (const host of ["nope.crablet", `${NOT_THERE}.crablet`]) {
      const { exitCode, stdout, stderr } = await crablet(["ssh-proxy", host])
      expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: "" })
      expect(stderr).toMatch(/^Error: /)
    }
  })

  test("runs this computer's ssh, with its options and exit code", async () => {
    const { id } = api.add({ name: "web" })
    const bin = path.join(here, "bin")
    await mkdir(bin)
    await writeFile(
      path.join(bin, "ssh"),
      '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 9\n',
      { mode: 0o755 }
    )
    const { exitCode, stdout } = await crablet(
      ["ssh", "web", "-L", "3000:localhost:3000", "ls", "--all"],
      { env: { PATH: `${bin}:${process.env.PATH}` } }
    )
    expect(exitCode).toBe(9)
    const words = stdout.trimEnd().split("\n")
    expect(words).toContain("User=crablet")
    expect(words.slice(words.indexOf(`${id}.crablet`))).toEqual([
      ...[`${id}.crablet`, "-L", "3000:localhost:3000", "ls", "--all"],
    ])

    const wrong = await crablet(["ssh", "nope"])
    expect(wrong.exitCode).toBe(255)
    expect(wrong.stderr).toContain('No live sandbox has the name "nope"')
  })

  test("setup makes sandboxes SSH hosts, once", async () => {
    const signedOut = await crablet(["ssh-setup"])
    expect(signedOut.stderr).toContain("can't see your CRABLET_API_KEY")

    const env = { CRABLET_API_KEY: undefined }
    await crablet(["login", "--api-key"], { env, stdin: API_KEY })
    await mkdir(path.join(here, ".ssh"))
    const theirs = path.join(here, ".ssh/config")
    await writeFile(theirs, "Host mine\n  User me\n")
    for (const _ of [1, 2]) {
      const { exitCode, stdout } = await crablet(["ssh-setup"], { env })
      expect(exitCode).toBe(0)
      expect(stdout).toContain("ssh my-app.crablet\n")
    }

    const ours = path.join(here, "config/crablet/ssh/config")
    expect(await readFile(theirs, "utf8")).toBe(
      `Include "${ours}"\n\nHost mine\n  User me\n`
    )
    const resolved = execFileSync("ssh", ["-G", "-F", theirs, "web.crablet"], {
      encoding: "utf8",
    })
    expect(resolved).toContain("\nuser crablet\n")
    expect(resolved).toContain(`XDG_CONFIG_HOME=${path.join(here, "config")} `)
    expect(resolved).toMatch(/\nproxycommand env .* ssh-proxy %n\n/)
    expect(
      execFileSync("ssh", ["-G", "-F", theirs, "mine"], { encoding: "utf8" })
    ).not.toMatch(/^proxycommand /m)
  })

  test("the setup survives an update", () => {
    expect(
      selfCommand(
        "/opt/homebrew/Cellar/crablet/0.5.0/bin/crablet",
        "/$bunfs/root/crablet"
      )
    ).toEqual(["/opt/homebrew/opt/crablet/bin/crablet"])
    expect(
      selfCommand("/usr/bin/node", "/usr/lib/crablet/dist/commands/ssh.js")
    ).toEqual(["/usr/bin/node", "/usr/lib/crablet/dist/main.js"])
  })
})

describe("task", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=me", "-c", "user.email=me@example.com", ...args],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim()

  /** A repository with the branches main and theirs. */
  async function repository() {
    const folder = path.join(here, "project")
    await mkdir(folder)
    git(folder, "init", "-b", "main")
    for (const branch of ["main", "theirs"]) {
      if (branch !== "main") git(folder, "switch", "-c", branch)
      git(folder, "commit", "--allow-empty", "-m", `on ${branch}`)
    }
    git(folder, "switch", "main")
    return folder
  }

  const parse = ({ stdout }: { stdout: string }) => JSON.parse(stdout)
  const head = (folder: string) =>
    git(folder, "log", "-1", "--format=%s", "HEAD")

  test("clones into a new sandbox, on a new branch, as ubuntu", async () => {
    const repo = await repository()
    const name = "Fix login"
    const { exitCode, stdout, stderr } = await crablet([
      ...["task", name, "--repo", repo],
    ])
    expect(stderr).toContain("the new branch Fix-login, from origin/main")
    expect(stderr).toContain("crablet ssh-setup")
    expect(exitCode).toBe(0)
    expect(stdout).toBe("fix-login.crablet\n")
    expect(api.sandboxes[0]!.input).toMatchObject({ name, user: "ubuntu" })
    const folder = api.path("/workspace/project")
    expect(git(folder, "branch", "--show-current")).toBe("Fix-login")
    expect(head(folder)).toBe("on main")

    // Its host would be the same.
    const again = await crablet(["task", "fix login", "--repo", repo])
    expect(again.exitCode).toBe(1)
    expect(again.stderr).toContain("fix-login.crablet is a sandbox already")
    expect(api.sandboxes).toHaveLength(1)
  })

  test("goes on in a snapshot's repository, with what is new", async () => {
    const repo = await repository()
    const folder = api.path("/home/project")
    git(here, "clone", repo, folder)
    git(repo, "switch", "theirs")
    git(repo, "commit", "--allow-empty", "-m", "newer")
    api.snapshots.push(
      { id: "snap_new", name: "project" },
      { id: "snap_old", name: "project" }
    )
    const result = await crablet([
      ...["task", "review", "--snapshot", "project"],
      ...["--branch", "theirs", "--json"],
    ])
    expect(parse(result)).toEqual({
      sandboxId: api.sandboxes[0]!.id,
      host: "review.crablet",
      folder,
      branch: "theirs",
      startedFrom: null,
    })
    expect(api.sandboxes[0]!.input).toMatchObject({ snapshotId: "snap_new" })
    expect(api.sandboxes[0]!.input).not.toHaveProperty("user")
    expect(head(folder)).toBe("newer")
  })

  test("goes on in a copy of a sandbox", async () => {
    const repo = await repository()
    git(here, "clone", repo, api.path("/workspace/project"))
    const { id } = api.add({ name: "project", user: "ubuntu" })
    const result = await crablet(["task", "a", "--fork", "project", "--json"])
    expect(parse(result)).toMatchObject({
      host: "a.crablet",
      folder: api.path("/workspace/project"),
      startedFrom: "origin/main",
    })
    expect(api.requests).toContain(`POST /v1/sandboxes/${id}/fork`)
    expect(api.sandboxes[1]!.input).toMatchObject({ name: "a", user: "ubuntu" })
    expect(statuses()).toEqual(["running", "running"])
  })

  test("leaves no sandbox behind when it fails", async () => {
    const missing = await crablet([
      ...["task", "a", "--repo", path.join(here, "missing")],
    ])
    expect(missing.exitCode).toBe(1)
    expect(missing.stderr).toContain("does not exist")

    api.snapshots.push({ id: "snap_1", name: null })
    const empty = await crablet(["task", "a", "--snapshot", "snap_1"])
    expect(empty.stderr).toContain("It has no repository")
    expect(statuses()).toEqual(["stopped", "stopped"])
  })

  test("starts nothing for what can't work", async () => {
    for (const [args, message] of [
      [["a"], "Say what to work on"],
      [["a", "--repo", "x/y", "--branch", "a..b"], "can't be a branch"],
      [["a", "--snapshot", "nope"], 'No snapshot has the name "nope"'],
      [["!", "--repo", "x/y"], "needs a letter"],
      [["a", "--fork", "nope"], 'No live sandbox has the name "nope"'],
      [["a", "--fork", "b", "--size", "large"], "--fork takes no options"],
      [["a", "--fork", "b", "--snapshot", "c"], "don't go together"],
    ] as const) {
      const { exitCode, stderr } = await crablet(["task", ...args])
      expect(exitCode).toBe(1)
      expect(stderr).toContain(message)
    }
    expect(api.sandboxes).toHaveLength(0)
  })
})

describe("t3", () => {
  const script = (lines: string) => `#!/bin/sh\n${lines}\n`

  /** Puts programs in a folder that only has them. */
  async function programs(folder: string, all: Record<string, string>) {
    await mkdir(folder, { recursive: true })
    for (const [name, lines] of Object.entries(all))
      await writeFile(path.join(folder, name), script(lines), { mode: 0o755 })
    return folder
  }

  /** A repository in the sandbox, and a stand-in for T3 Code. */
  beforeEach(async () => {
    const folder = api.path("/workspace/project")
    await mkdir(folder)
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: folder, stdio: "ignore" })
    git("init", "-b", "main")
    git(
      ...["-c", "user.name=me", "-c", "user.email=me@example.com"],
      ...["commit", "--allow-empty", "-m", "first"]
    )
    await programs(api.path("/home/fake"), {
      curl: 'test -e "$HOME/up"',
      t3: `echo "$*" >>"$HOME/calls"
case "$1 $2" in
  "serve "*)
    echo "http://localhost/pair#token=FIRST"
    if [ -e "$HOME/broken" ]; then echo "port is taken"; exit 3; fi
    touch "$HOME/up"; exec sleep 60 ;;
  "project add") echo ProjectAlreadyExistsError; exit 1 ;;
  "auth pairing") echo '{ "credential": "C0DE" }' ;;
esac`,
    })
    await writeFile(
      api.path("/home/.profile"),
      'export PATH="$HOME/fake:$PATH"\n'
    )
    api.snapshots.push({ id: "snap_1", name: "project" })
  })

  const calls = async () =>
    (await readFile(api.path("/home/calls"), "utf8")).trimEnd().split("\n")

  /** Opens links here, or only web pages without the app. */
  async function desktop({ app = true } = {}) {
    const opened = path.join(here, "opened")
    const open = `${app ? "" : 'case "$1" in t3code:*) exit 1 ;; esac\n'}echo "$1" >>'${opened}'`
    const bin = await programs(path.join(here, "bin"), {
      open,
      "xdg-open": open,
    })
    return {
      env: { PATH: `${bin}:${process.env.PATH}`, DISPLAY: ":1" },
      opened: () => readFile(opened, "utf8").catch(() => ""),
    }
  }

  const PAIR = "https://3773-preview.example/pair#token=C0DE"
  const start = ["t3", "Fix login", "--snapshot", "project"]

  test("opens a new sandbox in the app", async () => {
    const { env, opened } = await desktop()
    const { exitCode, stdout, stderr } = await crablet(start, { env })
    expect(stderr).toContain("the new branch Fix-login, from main")
    expect(stderr).toContain("choose your project under Fix login")
    expect(exitCode).toBe(0)
    expect(stdout).toBe("https://3773-preview.example\n")
    const link = new URL((await opened()).trim())
    expect(link.protocol).toBe("t3code:")
    expect(link.searchParams.get("pairingUrl")).toBe(PAIR)
    // The code is as good as a password.
    expect(stdout + stderr).not.toContain("C0DE")
    expect(await calls()).toEqual([
      "environment name Fix login",
      `serve --host 0.0.0.0 --port 3773 ${api.path("/workspace/project")}`,
      `project add ${api.path("/workspace/project")}`,
      "auth pairing create --ttl 5m --json",
    ])
    // The app signs the URL that it asks, and T3 Code checks that it is its own.
    expect(api.previews).toEqual([
      { port: 3773, access: "link", host: "public", background: true },
    ])
    const log = await stat(api.path("/home/.t3/crablet.log"))
    expect(log.mode & 0o777).toBe(0o600)
  })

  test("goes on in the sandbox that the task has", async () => {
    const env = { SSH_TTY: "/dev/pts/0" }
    await crablet(start, { env })
    const again = await crablet([...start, "--link"], { env })
    expect(again.exitCode).toBe(0)
    expect(again.stderr).toContain("is there already")
    expect(again.stdout).toBe(`${PAIR}\n`)
    expect(api.sandboxes).toHaveLength(1)
    const servers = (await calls()).filter((call) => call.startsWith("serve"))
    expect(servers).toHaveLength(1)
  })

  test("gives a copy an identity of its own", async () => {
    const data = api.path("/home/.t3/userdata")
    const id = path.join(data, "environment-id")
    await mkdir(data, { recursive: true })
    await writeFile(id, "original")
    api.add({ name: "a" })
    const env = { SSH_TTY: "/dev/pts/0" }
    // Not known to be a copy.
    expect(await crablet(["t3", "a"], { env })).toMatchObject({ exitCode: 0 })
    expect(await readFile(id, "utf8")).toBe("original")

    await writeFile(api.path("/home/.t3/crablet-sandbox"), "sbx_other\n/x\n")
    expect(await crablet(["t3", "a"], { env })).toMatchObject({ exitCode: 0 })
    await expect(stat(id)).rejects.toThrow("ENOENT")
  })

  test("opens the browser without the app, or when asked", async () => {
    const { env, opened } = await desktop({ app: false })
    const { stderr } = await crablet(start, { env })
    expect(stderr).toContain("in your browser")
    await expect.poll(opened).toBe(`${PAIR}\n`)
    await crablet([...start, "--web"], { env })
    await expect.poll(opened).toBe(`${PAIR}\n${PAIR}\n`)
  })

  test("starts from what is saved for the repository here", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: here, stdio: "ignore" })
    const env = { SSH_TTY: "/dev/pts/0" }
    const lost = await crablet(["t3", "a"], { env })
    expect(lost.stderr).toContain("Say what to work on")

    git("init")
    const source = api.add({ name: "project for agents" }, "paused")
    const setting = JSON.stringify({ internet: true, fork: source.id })
    git("config", "crablet.source", setting)
    const { exitCode, stderr } = await crablet(["t3", "a"], { env })
    expect(stderr).toContain("the new branch a, from main")
    expect(stderr).not.toContain("no agent yet")
    expect(exitCode).toBe(0)
    expect(api.requests).toContain(`POST /v1/sandboxes/${source.id}/fork`)

    // What the person says wins.
    const other = ["t3", "b", "--repo", "you/project"]
    expect((await crablet(other, { env })).stderr).toContain("no agent yet")
    const forks = api.requests.filter((line) => line.endsWith("/fork"))
    expect(forks).toHaveLength(1)
  })

  test("prepares a sandbox with the person the first time", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: here, stdio: "ignore" })
    git("init", "-b", "main")
    git(
      ...["-c", "user.name=me", "-c", "user.email=me@example.com"],
      ...["commit", "--allow-empty", "-m", "first"]
    )
    git("remote", "add", "origin", "git@github.com:you/project.git")
    // GitHub, here.
    await writeFile(
      path.join(here, ".gitconfig"),
      `[url "${api.path("/workspace/project")}"]\n  insteadOf = https://github.com/you/project\n`
    )
    const env = { CRABLET_API_KEY: API_KEY }
    const first = await atTerminal(
      ["t3", "a"],
      [
        ["Your choice", "1\r"],
        ["Paste the token", "github_pat_secret\r"],
        ["Your choice", "1\r"],
        ["&& claude", "\rexit\r"],
      ],
      env
    )
    expect(first).toMatchObject({ exitCode: 0, unanswered: [] })
    expect(first.output).toContain(PAIR)
    expect(statuses()).toEqual(["paused", "running"])

    // Nothing to ask from then on.
    const second = await atTerminal(["t3", "b"], [], env)
    expect(second.exitCode).toBe(0)
    expect(second.output).not.toContain("Your choice")
    expect(statuses()).toEqual(["paused", "running", "running"])
  })

  test("says why T3 Code didn't start, without its code", async () => {
    await writeFile(api.path("/home/broken"), "")
    const { exitCode, stderr } = await crablet(start)
    expect(exitCode).toBe(1)
    expect(stderr).toContain("port is taken")
    expect(stderr).not.toContain("token=")
    expect(statuses()).toEqual(["stopped"])
  })
})

describe("orca", () => {
  const COMMIT = "ORCA_REPO_REF_HEAD"

  /** What Orca says, for a repository with an older commit than its newest. */
  async function workspace() {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=me", "-c", "user.email=me@example.com", ...args],
        { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
      ).trim()
    const repo = path.join(here, "project")
    await mkdir(repo)
    git(repo, "init", "-b", "main")
    git(repo, "commit", "--allow-empty", "-m", "first")
    const commit = git(repo, "rev-parse", "HEAD")
    git(repo, "commit", "--allow-empty", "-m", "second")
    return {
      git,
      repo,
      env: {
        CRABLET_API_KEY: undefined,
        ORCA_VM_INSTANCE_ID: "orca-00000000-0000-0000-0000-0000abcd1234",
        ORCA_WORKSPACE_NAME: "Fix login",
        ORCA_REPO_URL: repo,
        ORCA_REPO_BRANCH: "me/fix-login",
        ORCA_REPO_REF: "refs/heads/main",
        [COMMIT]: commit,
      } as Record<string, string | undefined>,
    }
  }

  const name = "Fix login abcd1234"
  const signIn = () =>
    crablet(["login", "--api-key"], {
      stdin: API_KEY,
      env: { CRABLET_API_KEY: undefined },
    })

  test("starts, pauses, resumes and deletes a workspace's sandbox", async () => {
    const { env, git } = await workspace()
    await signIn()
    const early = await crablet(["orca", "create"], { env })
    expect(early.exitCode).toBe(1)
    expect(early.stderr).toContain("crablet orca setup")
    expect(api.sandboxes).toHaveLength(0)

    const setup = await crablet(["orca", "setup"], { env })
    expect(setup).toMatchObject({ exitCode: 0 })
    const { exitCode, stdout, stderr } = await crablet(["orca", "create"], {
      env,
    })
    expect(stderr).toContain("Starting a sandbox")
    expect(exitCode).toBe(0)
    const [sandbox] = api.sandboxes
    expect(sandbox!.input).toMatchObject({ name, user: "ubuntu" })
    const recipeResult = JSON.parse(stdout)
    const projectRoot = api.path("/workspace/project")
    expect(recipeResult).toEqual({
      schemaVersion: 2,
      checkoutMode: "provisioned-root",
      connection: {
        type: "ssh",
        projectRoot,
        target: {
          label: name,
          host: `${sandbox!.id}.app.crablet`,
          port: 22,
          username: "crablet",
        },
      },
      userData: { sandboxId: sandbox!.id },
    })
    expect(git(projectRoot, "branch", "--show-current")).toBe("me/fix-login")
    expect(git(projectRoot, "rev-parse", "HEAD")).toBe(env[COMMIT])

    const stdin = JSON.stringify({
      instanceId: env.ORCA_VM_INSTANCE_ID,
      workspaceName: "Fix login",
      recipeResult,
    })
    await crablet(["orca", "suspend"], { env, stdin })
    expect(statuses()).toEqual(["paused"])
    const resumed = await crablet(["orca", "resume"], { env, stdin })
    expect(JSON.parse(resumed.stdout)).toEqual(recipeResult)
    // One from before gets the address that lets its sandbox pause.
    const old = structuredClone(recipeResult)
    old.connection.target.host = `${sandbox!.id}.crablet`
    const moved = await crablet(["orca", "resume"], {
      env,
      stdin: JSON.stringify({ ...JSON.parse(stdin), recipeResult: old }),
    })
    expect(JSON.parse(moved.stdout)).toEqual(recipeResult)
    expect(statuses()).toEqual(["running"])
    await crablet(["orca", "destroy"], { env, stdin })
    expect(statuses()).toEqual(["stopped"])
  })

  test("starts from what setup saved for the repository", async () => {
    const { env, git, repo } = await workspace()
    await signIn()
    const outside = await crablet(["orca", "setup", "--fork", "x"], { env })
    expect(outside.stderr).toContain("for one repository")

    git(here, "init")
    api.add({ name: "project" })
    git(here, "clone", repo, api.path("/workspace/project"))
    await mkdir(api.path("/home/.orca"))
    const setup = await crablet(["orca", "setup", "--fork", "project"], { env })
    expect(setup.stdout).toContain("a copy of the sandbox project")
    // Without options, it stays.
    await crablet(["orca", "setup"], { env })
    expect(await crablet(["orca", "create"], { env })).toMatchObject({
      exitCode: 0,
    })
    expect(api.requests).toContain(
      `POST /v1/sandboxes/${api.sandboxes[0]!.id}/fork`
    )
    // It is another machine, so it needs an Orca server of its own.
    expect(await readdir(api.path("/home"))).not.toContain(".orca")
  })

  test("prepares a sandbox with the person, once for the repository", async () => {
    const { env, git, repo } = await workspace()
    await signIn()
    await writeFile(
      path.join(repo, "package.json"),
      '{\n  "packageManager": "npm@11.0.0+sha512.abc"\n}'
    )
    git(repo, "add", ".")
    git(repo, "commit", "-m", "npm")
    git(here, "init", "-b", "main")
    git(here, "commit", "--allow-empty", "-m", "first")
    git(here, "remote", "add", "origin", "git@github.com:you/project.git")
    git(here, "config", "user.name", "Ada")
    // GitHub, here and in the sandboxes.
    const config = `[url "${repo}"]\n  insteadOf = https://github.com/you/project\n`
    await writeFile(path.join(here, ".gitconfig"), config)
    await writeFile(api.path("/home/.gitconfig"), config)

    const setup = await atTerminal(
      ["orca", "setup"],
      [
        ["Your choice", "1\r"],
        ["Paste the token", "github_pat_secret\r"],
        ["Your choice", "1\r"],
        ["&& claude", "\rexit\r"],
      ],
      { ...env }
    )
    expect(setup).toMatchObject({ exitCode: 0, unanswered: [] })
    expect(setup.output).toContain("target_name=you&contents=write")
    expect(setup.output).not.toContain("github_pat_secret")
    const [source] = api.sandboxes
    expect(source).toMatchObject({
      status: "paused",
      input: {
        user: "ubuntu",
        network: { secrets: [{ host: "github.com" }] },
      },
    })
    expect(api.typed).toMatch(
      /^cd .+project' && npm install; sudo npm install -g @anthropic-ai\/claude-code && claude/
    )
    expect(await readFile(api.path("/home/.gitconfig"), "utf8")).toContain(
      "name = Ada"
    )
    const saved = git(here, "config", "crablet.source")
    expect(saved).toContain(source!.id)

    // As it was up to 0.10.
    git(here, "config", "--unset", "crablet.source")
    git(here, "config", "crablet.orca", saved)

    const again = await atTerminal(
      ["orca", "setup"],
      [
        ["Your choice", "2\r"],
        ["Your choice", "1\r"],
        ["Paste the token", "another\r"],
      ],
      { ...env }
    )
    expect(again).toMatchObject({ exitCode: 0, unanswered: [] })
    expect(source).toMatchObject({
      status: "paused",
      input: {
        network: {
          secrets: [
            {
              value: `Basic ${Buffer.from("x-access-token:another").toString("base64")}`,
            },
          ],
        },
      },
    })
  })

  test("keeps Orca's program for the next workspaces", async () => {
    const source = api.add({ name: "project" }, "paused")
    const workspace = api.add({ name })
    api.homes.set(source.id, "/source")
    await mkdir(api.path("/source/.orca-remote/orcad-0.0.9"), {
      recursive: true,
    })
    const files = {
      "orcad-active.json": '{\n  "active": "0.1.0+abc",\n  "previous": null\n}',
      "orcad-0.1.0+abc/.install-complete": "",
      "orcad-0.1.0+abc/.runtime-node": "123\n",
      "orcad-0.1.0+abc/.orcad-pid": "77",
      "orcad-0.1.0+abc/orcad.js": "run()",
      "runtimes/node-123/bin/node": "node",
      "runtimes/node-456/bin/node": "another",
    }
    for (const [file, content] of Object.entries(files)) {
      const at = api.path(`/home/.orca-remote/${file}`)
      await mkdir(path.dirname(at), { recursive: true })
      await writeFile(at, content)
    }

    const keep = () => crablet(["orca", "keep", workspace.id, "project"])
    expect(await keep()).toMatchObject({ exitCode: 0 })
    const kept = api.path("/source/.orca-remote")
    expect((await readdir(kept)).sort()).toEqual([
      "orcad-0.1.0+abc",
      "runtimes",
    ])
    expect((await readdir(`${kept}/orcad-0.1.0+abc`)).sort()).toEqual([
      ".install-complete",
      ".runtime-node",
      "orcad.js",
    ])
    expect(await readdir(`${kept}/runtimes`)).toEqual(["node-123"])
    expect(source.status).toBe("paused")

    // A copy that has it already says so.
    await mkdir(api.path("/home/.cache/crablet-orca"), { recursive: true })
    await writeFile(api.path("/home/.cache/crablet-orca/orcad-0.1.0+abc"), "")
    api.requests.length = 0
    await keep()
    expect(api.requests.join()).not.toContain("/pause")
  })

  test("deletes a sandbox that Orca never got to know", async () => {
    api.add({ name })
    api.add({ name: "Fix login" })
    const payload = {
      instanceId: "orca-00000000-0000-0000-0000-0000abcd1234",
      workspaceName: "Fix login",
    }
    for (const _ of [1, 2]) {
      const { exitCode } = await crablet(["orca", "destroy"], {
        stdin: JSON.stringify(payload),
      })
      expect(exitCode).toBe(0)
    }
    expect(statuses()).toEqual(["stopped", "running"])
  })
})

describe("snapshots of Docker images", () => {
  const create = ["snapshot", "create", "--from-image"]

  test("print their ID once they are ready", async () => {
    const made = await crablet([...create, "acme/app", "--name", "App"])
    expect(made).toMatchObject({ exitCode: 0, stdout: "snap_image\n" })
    expect(api.imageSnapshots).toEqual([{ fromImage: "acme/app", name: "App" }])

    const failed = await crablet([...create, "broken"])
    expect(failed.exitCode).toBe(1)
    expect(failed.stderr).toContain("could not pull")
  })

  test("take a password from the standard input", async () => {
    const login = ["--username", "me", "--password-stdin"]
    const { exitCode } = await crablet([...create, "acme/app", ...login], {
      stdin: "s3cret\n",
    })
    expect(exitCode).toBe(0)
    expect(api.imageSnapshots).toEqual([
      {
        fromImage: "acme/app",
        registry: { username: "me", password: "s3cret" },
      },
    ])
    for (const args of [
      ["snapshot", "create"],
      ["snapshot", "create", "sbx_1", "--from-image", "a"],
      [...create, "a", "--username", "me"],
      ["snapshot", "create", "sbx_1", ...login],
    ])
      expect((await crablet(args)).exitCode).toBe(1)
    expect(api.imageSnapshots).toHaveLength(1)
  })

  test("start sandboxes by name once they are ready", async () => {
    api.snapshots.push(
      { id: "snap_3", name: "app", status: "building" },
      { id: "snap_2", name: "app", status: "failed" },
      { id: "snap_1", name: "app" }
    )
    await crablet(["create", "--snapshot", "app"])
    expect(api.sandboxes[0]!.input).toMatchObject({ snapshotId: "snap_1" })
  })
})

describe("the API key", () => {
  const signedOut = { CRABLET_API_KEY: undefined }
  const file = () => path.join(here, "config/crablet/config.json")

  test("is saved for its owner only, and used", async () => {
    const { exitCode, stdout, stderr } = await crablet(["login", "--api-key"], {
      env: signedOut,
      stdin: `${API_KEY}\n`,
    })
    expect(exitCode).toBe(0)
    expect(stdout + stderr).not.toContain(API_KEY)
    expect((await stat(file())).mode & 0o777).toBe(0o600)

    const status = await crablet(["status", "--json"], { env: signedOut })
    expect(JSON.parse(status.stdout)).toMatchObject({ apiKeyFrom: "login" })
    expect(status.stdout).not.toContain(API_KEY)

    expect((await crablet(["logout"], { env: signedOut })).exitCode).toBe(0)
    await expect(stat(file())).rejects.toThrow("ENOENT")
    // It may be used elsewhere.
    expect(api.endedKeys).toEqual([])
  })

  test("can be an argument", async () => {
    await crablet(["login", "--api-key", API_KEY], { env: signedOut })
    const { exitCode } = await crablet(["status"], { env: signedOut })
    expect(exitCode).toBe(0)
  })

  test("is only sent to the API it was saved for", async () => {
    await crablet(["login", "--api-key"], { env: signedOut, stdin: API_KEY })
    const other = await new FakeApi().listen()
    const { stderr } = await crablet(["list"], {
      env: { ...signedOut, CRABLET_API_URL: other.url },
    })
    expect(stderr).toContain("You aren't signed in")
    expect(other.requests).toEqual([])
  })

  test("isn't saved, or repeated, when it doesn't work", async () => {
    const { exitCode, stdout, stderr } = await crablet(["login", "--api-key"], {
      env: signedOut,
      stdin: "crb_wrong",
    })
    expect(exitCode).toBe(1)
    expect(stdout + stderr).not.toContain("crb_wrong")
    await expect(stat(file())).rejects.toThrow("ENOENT")
  })

  test("can come from a login in the browser", async () => {
    // A browser that only notes what it was to open.
    const bin = path.join(here, "bin")
    await mkdir(bin)
    for (const name of ["open", "xdg-open"])
      await writeFile(
        path.join(bin, name),
        `#!/bin/sh\necho "$1" > "${here}/opened"\n`,
        { mode: 0o755 }
      )
    const env = {
      ...signedOut,
      PATH: `${bin}:${process.env.PATH}`,
      DISPLAY: ":0",
    }
    api.loginAnswers = ["pending", 500, 429, "pending", "approved"]
    const { exitCode, stdout, stderr } = await crablet(["login"], { env })
    expect(exitCode).toBe(0)
    expect(stdout).toBe("")
    expect(stderr).toContain("BCDF-GHJK")
    expect(stderr).toContain("Signed in to Acme")
    expect(stderr).not.toContain(LOGIN_KEY)
    expect(api.login).toEqual({ device: os.hostname() })
    expect((await stat(file())).mode & 0o777).toBe(0o600)
    await expect
      .poll(() => readFile(path.join(here, "opened"), "utf8").catch(() => ""))
      .toBe(`${api.url}/cli-login?code=BCDF-GHJK\n`)

    expect((await crablet(["list"], { env })).exitCode).toBe(0)
    const { stderr: out } = await crablet(["logout"], { env })
    expect(out).toContain("The key is deleted")
    expect(api.endedKeys).toEqual([LOGIN_KEY])
    await expect(stat(file())).rejects.toThrow("ENOENT")
  })

  test("from a login is deleted once another replaces it", async () => {
    api.loginAnswers = ["approved"]
    await crablet(["login", "--no-browser"], { env: signedOut })
    await crablet(["login", "--api-key"], { env: signedOut, stdin: API_KEY })
    expect(api.endedKeys).toEqual([LOGIN_KEY])
    await crablet(["logout"], { env: signedOut })
    expect(api.endedKeys).toEqual([LOGIN_KEY])
  })

  test.each([
    ["denied", "canceled in the browser"],
    [404, "Nobody approved the login in time"],
  ] as const)("isn't there when the answer is %s", async (answer, message) => {
    api.loginAnswers = ["pending", answer]
    const { exitCode, stderr } = await crablet(["login", "--no-browser"], {
      env: signedOut,
    })
    expect(exitCode).toBe(1)
    expect(stderr).toContain(message)
    await expect(stat(file())).rejects.toThrow("ENOENT")
  })

  test("has to go over https", async () => {
    const { stderr } = await crablet(["list"], {
      env: { CRABLET_API_URL: "http://api.example.com" },
    })
    expect(stderr).toContain("must start with https://")
  })
})

describe("a sandbox", () => {
  test("goes by its name, or how its ID starts, in every command", async () => {
    api.add()
    const { id } = api.add({ name: "my app" })
    await writeFile(path.join(here, "a.txt"), "a")
    for (const which of ["my app", "sbx_2"]) {
      const listed = "GET /v1/sandboxes?"
      api.requests.length = 0
      for (const args of [
        ["exec", which, "true"],
        ["cp", "a.txt", `${which}:a.txt`],
        ["cp", `${which}:a.txt`, "b.txt"],
        ["file", "ls", which],
        ["file", "mv", `${which}:a.txt`, `${id}:b.txt`],
        ["file", "rm", `${which}:b.txt`],
        ["get", which],
        ["top", which],
        ["kill", which, "42"],
      ])
        expect(await crablet(args)).toMatchObject({ exitCode: 0 })
      for (const request of api.requests)
        expect(request.startsWith(listed) || request.includes(id)).toBe(true)
    }
    const json = await crablet(["exec", "my app", "--json", "true"])
    expect(JSON.parse(json.stdout).sandboxId).toBe(id)
    const { stderr } = await crablet(["delete", "my app"])
    expect(stderr).toBe(`Deleted ${id}\n`)
    expect(statuses()).toEqual(["running", "stopped"])
  })

  test("with its whole ID isn't looked up", async () => {
    const { id } = api.add()
    await crablet(["get", id])
    expect(api.requests).toEqual([`GET /v1/sandboxes/${id}`])
  })

  test("has to be the only one that is meant", async () => {
    const ids = [1, 2].map(() => api.add({ name: "web" }).id)
    for (const which of ["web", "sbx_"]) {
      const { exitCode, stderr } = await crablet(["delete", which])
      expect(exitCode).toBe(1)
      if (which === "web") for (const id of ids) expect(stderr).toContain(id)
    }
    expect(statuses()).toEqual(["running", "running"])
  })

  test("isn't guessed from a name that is gone, or an empty variable", async () => {
    api.add()
    api.add({ name: "old" }, "stopped")
    // The first one's ID starts with 1f.
    for (const which of ["1f", "old", "sbx_9", ""])
      expect((await crablet(["delete", which])).exitCode).toBe(1)
    expect(api.sandboxes[0]!.status).toBe("running")
    const { stderr } = await crablet(["delete", "old"])
    expect(stderr).toContain('No live sandbox has the name "old"')
  })
})

test("create prints the ID alone, and sends no timeout of its own", async () => {
  const { stdout, stderr } = await crablet(["create"])
  expect(stdout).toBe(`${api.sandboxes[0]!.id}\n`)
  expect(stderr).toBe("")
  expect(api.sandboxes[0]!.input).toEqual({ image: "base", size: "small" })
})

test("create takes labels, variables and both timeouts", async () => {
  const { exitCode } = await crablet(
    [
      ...["create", "--label", "team=web", "--label", "run=a=b"],
      ...["-e", "MODE=test", "-e", "MINE"],
      ...["--timeout", "1h", "--idle-timeout", "5m"],
    ],
    { env: { MINE: "here" } }
  )
  expect(exitCode).toBe(0)
  expect(api.sandboxes[0]!.input).toEqual({
    image: "base",
    size: "small",
    labels: { team: "web", run: "a=b" },
    env: { MODE: "test", MINE: "here" },
    timeoutSeconds: 3600,
    idleTimeoutSeconds: 300,
  })
  const { stdout } = await crablet(["get", api.sandboxes[0]!.id])
  expect(stdout).toMatch(/^Labels: +team=web, run=a=b$/m)
  expect(stdout).toMatch(/^Pauses: +after 5m without use$/m)
  expect(stdout).toMatch(/^Ends: +in 1h /m)

  await crablet(["list", "--label", "team=web"])
  expect(api.requests.at(-1)).toContain("&label=team%3Dweb")
})

test("create starts several that are alike", async () => {
  const { stdout } = await crablet(["create", "-n", "3", "--name", "web"])
  expect(api.sandboxes.map(({ input }) => input.name)).toEqual(
    Array(3).fill("web")
  )
  expect(stdout.trimEnd().split("\n").sort()).toEqual(
    api.sandboxes.map(({ id }) => id)
  )
  for (const count of ["0", "101", "two", ""])
    expect((await crablet(["create", "--count", count])).exitCode).toBe(1)
  expect(api.sandboxes).toHaveLength(3)
})

test("create starts several at the same time", async () => {
  api.createMs = 500
  const begin = Date.now()
  await crablet(["create", "--count", "20"])
  expect(api.sandboxes).toHaveLength(20)
  expect(Date.now() - begin).toBeLessThan(5000)
})

test("create --json is a list only with --count", async () => {
  const create = async (...args: string[]) =>
    JSON.parse((await crablet(["create", "--json", ...args])).stdout)
  expect(await create()).toMatchObject({ status: "running" })
  expect(await create("--count", "1")).toHaveLength(1)
  expect(await create("--count", "2")).toHaveLength(2)
})

test("create leaves none of several if one can't start", async () => {
  api.liveLimit = 2
  api.add({ name: "before" })
  const full = await crablet(["create", "-n", "2"])
  expect(full.exitCode).toBe(1)
  expect(full.stderr).toContain("1 of at most 2 sandboxes are live")
  expect(statuses()).toEqual(["running"])

  // Someone else starts one meanwhile.
  api.liveLimit = 3
  api.reportsLimit = 10
  const { exitCode, stdout, stderr } = await crablet(["create", "-n", "4"])
  expect(exitCode).toBe(1)
  expect(stdout).toBe("")
  expect(stderr.match(/sandbox_limit_reached/g)).toHaveLength(1)
  expect(statuses()).toEqual(["running", "stopped", "stopped"])
})

test("list and get show sandboxes with and without a deadline", async () => {
  const { id } = api.add()
  api.add({ timeoutSeconds: 300 })
  const { stdout: list } = await crablet(["list"])
  expect(list).toMatch(/now +-\n.* now +in 5m\n$/)
  const { stdout: get } = await crablet(["get", id])
  expect(get).toMatch(/^Pauses: +after 10m without use$/m)
  const never = api.add({ idleTimeoutSeconds: 0 })
  expect((await crablet(["get", never.id])).stdout).toMatch(/^Pauses: +never$/m)
})

test("fork copies a sandbox, and prints the copies' IDs", async () => {
  api.add({ name: "web", idleTimeoutSeconds: 300 })
  const { stdout } = await crablet(["fork", "web", "-n", "2", "--name", "try"])
  expect(api.sandboxes.slice(1)).toMatchObject([
    { input: { name: "try", idleTimeoutSeconds: 300 } },
    { input: { name: "try", idleTimeoutSeconds: 300 } },
  ])
  const ids = api.sandboxes.slice(1).map(({ id }) => id)
  expect(stdout).toBe(`${ids.join("\n")}\n`)

  api.kept = "files"
  const { stderr } = await crablet(["fork", "web"])
  expect(stderr).toContain("Only the files were copied")
  expect(api.sandboxes).toHaveLength(4)
  for (const count of ["0", "101", "two"])
    expect((await crablet(["fork", "web", "-n", count])).exitCode).toBe(1)
  expect(api.sandboxes).toHaveLength(4)
})

test("pause says whether what ran in it goes on", async () => {
  // A paused one always has an end.
  api.add({ name: "web", timeoutSeconds: 300 })
  expect((await crablet(["pause", "web"])).stderr).toContain(
    "with what runs in it"
  )
  api.kept = "files"
  expect((await crablet(["pause", "web"])).stderr).toContain("ended")
})

test("list stops at the first sandbox that stopped", async () => {
  for (const status of ["running", "running", "paused"]) api.add({}, status)
  for (let i = 0; i < 9; i++) api.add({}, "stopped")
  const { stdout } = await crablet(["list", "--json"])
  expect(JSON.parse(stdout)).toHaveLength(3)
  expect(api.requests).toHaveLength(2)
  const { stdout: all } = await crablet(["list", "--all", "--json"])
  expect(JSON.parse(all)).toHaveLength(12)
})

test("delete goes on after one that fails", async () => {
  const { id } = api.add()
  const { exitCode, stderr } = await crablet(["delete", NOT_THERE, id])
  expect(exitCode).toBe(1)
  expect(stderr).toContain(`${NOT_THERE}: not_found`)
  expect(statuses()).toEqual(["stopped"])
})

test("a wrong command line ends with 2", async () => {
  for (const args of [[], ["nope"], ["get"], ["list", "--nope"]])
    expect((await crablet(args)).exitCode).toBe(2)
  expect((await crablet(["--help"])).exitCode).toBe(0)
})

test("help shows what --help does, for any command", async () => {
  for (const names of [[], ["run"], ["file", "ls"]]) {
    const help = await crablet(["help", ...names])
    expect(help).toMatchObject({ exitCode: 0, stderr: "" })
    expect(help).toEqual(await crablet([...names, "--help"]))
  }
  expect(await crablet(["help", "file", "nope"])).toMatchObject({
    exitCode: 2,
    stderr: expect.stringContaining("unknown command 'nope'"),
  })
  expect(await crablet(["version"])).toEqual(await crablet(["--version"]))
})

test("a wrong command line is told how it is written", async () => {
  for (const [args, usage] of [
    [["nope"], "crablet <command> [options]"],
    [["run"], "crablet run [options] [--] <command...>"],
    [["exec"], "crablet exec <sandbox> [options] [--] <command...>"],
    [["exec", "sbx_1"], "crablet exec <sandbox> [options] [--] <command...>"],
    [["file", "cat"], "crablet file cat [options] <path>"],
  ] as const) {
    const { stdout, stderr } = await crablet([...args])
    expect(stdout).toBe("")
    expect(stderr).toContain(`Usage: ${usage}\nFor more: crablet`)
  }
  expect(api.requests).toEqual([])
})

test("a login opens a browser only where someone sees it", () => {
  const windows = ["rundll32.exe", "url.dll,FileProtocolHandler"]
  expect(browserCommand({}, "darwin", "")).toEqual(["open"])
  expect(browserCommand({}, "win32", "")).toEqual(windows)
  expect(browserCommand({}, "linux", "6.6-microsoft-WSL2")).toEqual(windows)
  expect(browserCommand({ DISPLAY: ":0" }, "linux", "6.8")).toEqual([
    "xdg-open",
  ])
  expect(browserCommand({}, "linux", "6.8")).toBeNull()
  expect(browserCommand({ SSH_CONNECTION: "x" }, "darwin", "")).toBeNull()
})
