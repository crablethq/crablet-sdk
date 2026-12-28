import { expect, test } from "vitest"

import { findInstallation, isNewer } from "../src/commands/update.ts"

const INSIDE = "/$bunfs/root/crablet"

test.each([
  [
    "/opt/homebrew/Cellar/crablet/0.1.2/bin/crablet",
    INSIDE,
    { from: "homebrew", brew: "/opt/homebrew/bin/brew" },
  ],
  [
    "/Users/you/.local/bin/crablet",
    INSIDE,
    { from: "script", folder: "/Users/you/.local/bin" },
  ],
  [
    "/usr/bin/node",
    "/usr/local/lib/node_modules/crablet/dist/commands/update.js",
    { from: "npm", prefix: "/usr/local" },
  ],
  // Node.js from Homebrew, and crablet from npm.
  [
    "/opt/homebrew/Cellar/node/26.0.0/bin/node",
    "/opt/homebrew/lib/node_modules/crablet/dist/commands/update.js",
    { from: "npm", prefix: "/opt/homebrew" },
  ],
  [
    "/usr/bin/node",
    "/home/you/.npm/_npx/1a2b/node_modules/crablet/dist/commands/update.js",
    { from: "elsewhere" },
  ],
  [
    "/usr/bin/node",
    "/home/you/project/packages/cli/src/commands/update.ts",
    { from: "elsewhere" },
  ],
])("finds how %s was installed (%s)", (program, module, installation) => {
  expect(findInstallation(program, module)).toEqual(installation)
})

test("compares versions by number", () => {
  expect(isNewer("0.10.0", "0.9.9")).toBe(true)
  expect(isNewer("0.1.2", "0.1.2")).toBe(false)
  expect(isNewer("0.1.2", "0.2.0")).toBe(false)
})
