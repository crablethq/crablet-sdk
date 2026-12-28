import { defineConfig } from "vitest/config"

// Against small servers made for each test.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } })
