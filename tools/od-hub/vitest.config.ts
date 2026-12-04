import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Failure budgets, not expected durations: the whole suite runs in ~10 s
    // locally, but `validate:hub-tests` shares one loaded Runner with the other
    // lanes, where SSE and daemon-boot hooks have run past Vitest's 5 s / 10 s
    // defaults (pipeline 461253). Same numbers as apps/web and apps/daemon.
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
