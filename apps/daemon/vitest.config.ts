import { configDefaults, defineConfig } from 'vitest/config';

// Suites that launch a real Chromium. Starting it on a loaded CI Runner can
// take tens of seconds, so they run as their own project with a longer test and
// hook budget, and CI gives them their own serial lane (`--project
// daemon-browser`) instead of batching them with the other daemon suites.
export const browserSuites = [
  'tests/auth/project-flow-multi-user.test.ts',
  'tests/browser-sessions.test.ts',
  'tests/web-clone-browser-runtime.test.ts',
];

export default defineConfig({
  test: {
    environment: 'node',
    // These suites mutate process-wide env/PATH and bind real local servers.
    // Keep files serial so fake agent binaries stay scoped to their tests.
    fileParallelism: false,
    setupFiles: ['tests/setup.ts'],
    testTimeout: 20_000,
    projects: [
      {
        extends: true,
        test: {
          name: 'daemon',
          include: ['tests/**/*.test.{ts,tsx,js,mjs,cjs}'],
          exclude: [...configDefaults.exclude, ...browserSuites],
        },
      },
      {
        extends: true,
        test: {
          name: 'daemon-browser',
          include: browserSuites,
          testTimeout: 180_000,
          hookTimeout: 180_000,
        },
      },
    ],
  },
});
