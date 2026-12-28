import { defineConfig } from "vitest/config"

// The CLI as a program of its own, against a small stand-in for the API.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], testTimeout: 20_000 },
})
