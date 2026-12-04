import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@excalidraw/excalidraw': resolve(__dirname, 'tests/helpers/excalidraw-mock.tsx'),
      'motion/react': resolve(__dirname, 'tests/helpers/motion-mock.tsx'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.{ts,tsx}'],
    // Failure budgets, not expected durations. The component suites that mount
    // ProjectView / FileWorkspace / FileViewer / App finish a case in well under
    // a second here, but on the loaded shared CI Runner the same case has taken
    // >5 s (pipeline 461256: FileWorkspace.flow "does not save an empty
    // fallback…" at 5000 ms), so Vitest's 5 s default turned Runner contention
    // into a red lane. Keep testTimeout above the shared Testing Library
    // asyncUtilTimeout (3 s, tests/setup/jsdom-lexical.ts) so a failed wait
    // still prints Testing Library's assertion/DOM diagnostics. CI widens the
    // heavy groups further on the command line (.github/scripts/validate.sh).
    testTimeout: 20_000,
    hookTimeout: 30_000,
    setupFiles: ['./tests/setup/jsdom-lexical.ts', './tests/setup/coalesced-get-reset.ts'],
  },
});
