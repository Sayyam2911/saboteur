import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Engine tests drive real git and an in-process PostgreSQL; on Windows that is slow.
    testTimeout: 90_000,
    hookTimeout: 90_000,
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
  },
});
