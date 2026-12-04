import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DAEMON_STARTUP_TIMEOUT_MS,
  STARTUP_TIMEOUT_ENV,
  startupTimeoutMs,
  waitForDaemonRuntime,
  waitForWebRuntime,
} from "../src/sidecar-client.js";

describe("sidecar startup waits", () => {
  it("allows daemon initialization to continue past the legacy 35 second deadline", () => {
    assert.equal(DAEMON_STARTUP_TIMEOUT_MS, 120_000);
  });

  it("lets the caller raise, never lower, the daemon/web readiness budget", () => {
    assert.equal(startupTimeoutMs(35_000, {}), 35_000);
    assert.equal(startupTimeoutMs(35_000, { [STARTUP_TIMEOUT_ENV]: "180000" }), 180_000);
    assert.equal(startupTimeoutMs(120_000, { [STARTUP_TIMEOUT_ENV]: "60000" }), 120_000);
    for (const bad of ["", "abc", "-5", "1e6", "18 0000"]) {
      assert.equal(startupTimeoutMs(35_000, { [STARTUP_TIMEOUT_ENV]: bad }), 35_000);
    }
  });

  it("fails immediately when a spawned app exits before publishing status", async () => {
    const waits = [
      ["daemon", waitForDaemonRuntime],
      ["web", waitForWebRuntime],
    ] as const;

    for (const [appName, waitForRuntime] of waits) {
      const startedAt = Date.now();
      await assert.rejects(
        waitForRuntime(
          { base: "unused", namespace: `exited-${appName}-${process.pid}` },
          5_000,
          () => false,
        ),
        new RegExp(`${appName} exited before exposing status`),
      );
      assert.ok(Date.now() - startedAt < 1_000);
    }
  });
});
