// Prints the Homebrew formula for a release's executables.
//
//   node scripts/homebrew-formula.mjs 0.2.0 SHA256SUMS > Formula/crablet.rb
//
// publish.yml puts it in https://github.com/crablethq/homebrew-tap.
import { readFileSync } from "node:fs"

const [version, sums] = process.argv.slice(2)
if (!/^\d+\.\d+\.\d+$/.test(version ?? "") || !sums) {
  console.error("Usage: homebrew-formula.mjs <major.minor.patch> <SHA256SUMS>")
  process.exit(2)
}

/** From the archive's name to its checksum. */
const checksums = new Map(
  readFileSync(sums, "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split(/\s+/).reverse())
)

/** Where the executable for a kind of computer is, and what it has to be. */
function source(target) {
  const name = `crablet-${target}.tar.gz`
  const checksum = checksums.get(name)
  if (!/^[0-9a-f]{64}$/.test(checksum ?? ""))
    throw new Error(`${sums} has no checksum for ${name}`)
  return `url "https://github.com/crablethq/crablet-sdk/releases/download/v${version}/${name}"
      sha256 "${checksum}"`
}

process.stdout
  .write(`# Written by the releases of https://github.com/crablethq/crablet-sdk.
class Crablet < Formula
  desc "Run commands in your own Linux sandbox in the cloud"
  homepage "https://crablet.dev"
  version "${version}"
  license "MIT"

  on_macos do
    on_arm do
      ${source("darwin-arm64")}
    end
    on_intel do
      ${source("darwin-x64")}
    end
  end

  on_linux do
    on_arm do
      ${source("linux-arm64")}
    end
    on_intel do
      ${source("linux-x64")}
    end
  end

  def install
    bin.install "crablet"
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/crablet --version").strip
  end
end
`)
