import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Failure budgets, not expected durations: validate:packages-tests runs this
    // suite on the loaded shared Runner, where Vitest's 5 s default has turned
    // contention into red (pipeline 462896, tools/serve). Same numbers as
    // apps/web, apps/daemon and tools/od-hub.
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
