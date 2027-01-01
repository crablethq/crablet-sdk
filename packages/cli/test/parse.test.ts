import { execFileSync } from "node:child_process"
import { describe, expect, test } from "vitest"

import {
  parseDuration,
  parseEnv,
  parseLocation,
  parseSecret,
  toCommand,
} from "../src/parse.ts"

test("durations", () => {
  expect(["90", "90s", "10m", "1h"].map(parseDuration)).toEqual([
    90, 90, 600, 3600,
  ])
  for (const text of ["", "m", "1.5h", "-1", "1h30m", "10 m"])
    expect(() => parseDuration(text)).toThrow("isn't a duration")
})

test("environment variables: given here, or passed on", () => {
  expect(
    parseEnv(["A=1", "B=x=y", "C=", "HERE"], { HERE: "passed on" })
  ).toEqual({ A: "1", B: "x=y", C: "", HERE: "passed on" })
  expect(() => parseEnv(["GONE"], {})).toThrow("GONE isn't set")
})

describe("secrets", () => {
  const env = { TOKEN: "t0ken" }

  test("name a host and a variable", () => {
    expect(parseSecret("api.github.com=TOKEN", env)).toEqual({
      host: "api.github.com",
      header: "Authorization",
      value: "Bearer t0ken",
      env: "TOKEN",
    })
    expect(parseSecret("api.example.com:X-Api-Key=TOKEN", env)).toEqual({
      host: "api.example.com",
      header: "X-Api-Key",
      value: "t0ken",
      env: "TOKEN",
    })
  })

  test("sign in git, which uses Basic", () => {
    const { value, ...secret } = parseSecret("github.com=TOKEN", env)
    expect(secret).toEqual({ host: "github.com", header: "Authorization" })
    expect(value).toMatch(/^Basic /)
    expect(Buffer.from(value.slice(6), "base64").toString()).toBe(
      "x-access-token:t0ken"
    )
  })

  test("don't repeat a value that was typed by mistake", () => {
    for (const entry of ["api.github.com=Bearer ghp_1", "ghp_1", "a.b=ghp-1"])
      expect(() => parseSecret(entry, env)).toThrow(
        /^--secret takes a host and the name of an environment variable$/
      )
  })
})

test("paths here and in a sandbox", () => {
  const inSandbox = (text: string) => parseLocation(`sbx_7f3a:${text}`)
  expect(parseLocation("./a:b")).toEqual({ sandbox: null, path: "./a:b" })
  expect(inSandbox("")).toEqual({
    sandbox: "sbx_7f3a",
    path: "/workspace",
    isInHome: false,
    isFolder: true,
    isContents: false,
  })
  expect(parseLocation("my app:a.ts")).toMatchObject({ sandbox: "my app" })
  expect(parseLocation("C:\\a", "win32").sandbox).toBeNull()
  expect(inSandbox("src/a.ts")).toMatchObject({
    path: "/workspace/src/a.ts",
    isFolder: false,
  })
  expect(inSandbox("/srv/")).toMatchObject({ path: "/srv", isFolder: true })
  expect(inSandbox("~/x")).toMatchObject({
    path: "/root/x",
    isInHome: true,
  })
  expect(inSandbox("out/.")).toMatchObject({
    path: "/workspace/out",
    isContents: true,
  })
})

describe("the command", () => {
  test("is a line of shell when it is one argument", () => {
    expect(toCommand(["npm ci && npm test"])).toBe("npm ci && npm test")
    expect(toCommand(["--", "ls"])).toBe("ls")
  })

  test("keeps several arguments as they are", () => {
    const words = ["a b", "it's", '"', "$HOME", "`id`", "", "*", "a\nb", "é"]
    const command = toCommand(["printf", "%s|", ...words])
    expect(execFileSync("bash", ["-c", command], { encoding: "utf8" })).toBe(
      words.map((word) => `${word}|`).join("")
    )
  })

  test("has to be there", () => {
    for (const words of [[], ["--"], [" "]])
      expect(() => toCommand(words)).toThrow("Say which command to run")
  })
})
