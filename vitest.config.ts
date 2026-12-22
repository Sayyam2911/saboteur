import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Engine tests drive real git and an in-process PostgreSQL; on Windows that is slow, and a
    // full parallel run makes the slowest ones (publish, run controller) take several times longer
    // than alone (about 20s alone, past 90s under load). The limit only has to catch a real hang.
    testTimeout: 180_000,
    hookTimeout: 180_000,
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
  },
});
