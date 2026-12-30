// Orca's own server, which it puts into every sandbox that doesn't have it:
// about 70 MB, sent from the person's computer. So it is kept in the sandbox
// that new workspaces are copies of. Orca names it by what is in it, and starts
// one that is there already.

import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import type { ReadableStream } from "node:stream/web"

import type { SandboxInfo, SandboxRef } from "@crablethq/sdk"

import { uploadChunks } from "./transfer.ts"

/** Where a copy remembers which ones it had from the start. */
const HAD = "$HOME/.cache/crablet-orca"

/** Removes what the program wrote about the time it ran. */
const forgetRun = (folder: string) =>
  `find ${folder} -maxdepth 2 -type f \\( -name ".orcad-*" -o -name "orcad.log" \\) -delete`

/**
 * Orca runs a server of its own in each sandbox. One that was copied would have
 * the same identity as the first, so Orca has to start a new one. Its program
 * can stay.
 */
export const FORGET_ORCA = `cd "$HOME"
pkill -KILL -f "$HOME/[.]orca-remote/"
mkdir -p "${HAD}" && rm -rf "${HAD}"/*
for complete in .orca-remote/orcad-*/.install-complete; do
  [ -e "$complete" ] && touch "${HAD}/$(basename "$(dirname "$complete")")"
done
rm -rf .orca .orca-remote/orcad-active.json
${forgetRun(".orca-remote")} 2>/dev/null
true`

/**
 * Waits up to `seconds` for the program that Orca runs here, and packs it.
 * Prints nothing if there is none, or if this sandbox had it from the start.
 */
const pack = (archive: string, seconds: number) => `set -eu
cd "$HOME"
left=${seconds}
active() { sed -n 's/.*"active": *"\\([^"/]*\\)".*/\\1/p' .orca-remote/orcad-active.json 2>/dev/null || true; }
until [ -n "$(active)" ]; do
  [ "$left" -gt 0 ] || exit 0
  left=$((left - 1))
  sleep 1
done
slot=orcad-$(active)
[ ! -e "${HAD}/$slot" ] || exit 0
[ -e ".orca-remote/$slot/.install-complete" ] || exit 0
node=runtimes/node-$(cat ".orca-remote/$slot/.runtime-node")
# 1 is a file that changed meanwhile, which is only ever a log.
tar -czf ${archive} -C .orca-remote "$slot" "$node" || [ $? -eq 1 ]
echo packed`

/**
 * Takes the place of older ones, unless Orca is working in this sandbox. The
 * parts appear as a whole, because a copy can be made at any moment.
 */
const unpack = (archive: string) => `set -eu
cd "$HOME"
mkdir -p .orca-remote/runtimes
new=$(mktemp -d .orca-remote/.crablet-XXXXXX)
trap 'rm -rf "$new" ${archive}' EXIT
tar -xzpf ${archive} -C "$new"
${forgetRun('"$new"')}
pgrep -f "$HOME/[.]orca-remote/" >/dev/null || rm -rf .orca-remote/orcad-* .orca-remote/runtimes/node-*
for part in runtimes/node-* orcad-*; do
  for from in "$new"/$part; do
    to=.orca-remote/\${from#"$new"/}
    [ -e "$to" ] || mv "$from" "$to"
  done
done`

async function run(sandbox: SandboxRef, script: string): Promise<string> {
  const { exitCode, stdout, stderr } = await sandbox.run(script, { cwd: "/" })
  if (exitCode !== 0) throw new Error(stderr.trim())
  return stdout.trim()
}

/** A paused sandbox is kept for 30 days, and using it starts them again. */
const RENEW_MS = 20 * 24 * 60 * 60 * 1000

const isEnding = ({ status, expiresAt }: SandboxInfo) =>
  status === "paused" &&
  expiresAt !== null &&
  Date.parse(expiresAt) - Date.now() < RENEW_MS

/**
 * Puts the program that Orca uses in `from` into `to`, so that copies of `to`
 * have it. `to` is paused afterwards if it was before.
 */
export async function keepProgram(
  from: SandboxRef,
  to: SandboxRef,
  /** How long to wait for Orca to have it in `from`. */
  { seconds = 0 } = {}
): Promise<boolean> {
  const archive = `/tmp/.crablet-${randomUUID()}`
  const packed = await run(from, pack(archive, seconds))
  const before = await to.get()
  if (!packed && !isEnding(before)) return false
  try {
    if (packed) {
      const { stream } = await from.files.readStream(archive)
      await uploadChunks(
        to,
        Readable.fromWeb(stream as ReadableStream),
        archive
      )
      await run(to, unpack(archive))
    } else await to.resume()
  } finally {
    await Promise.allSettled([
      packed && from.run(`rm -f ${archive}`),
      before.status === "paused" && to.pause(),
    ])
  }
  return Boolean(packed)
}
