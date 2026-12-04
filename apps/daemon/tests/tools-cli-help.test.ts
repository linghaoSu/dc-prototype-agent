import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runDesignIntakeToolCli } from '../src/tools-design-intake-cli.js';
import { runDeliverableSyntaxToolCli } from '../src/tools-deliverable-syntax-cli.js';
import { runDesignSystemsToolCli } from '../src/tools-design-systems-cli.js';
import { runLiveArtifactsToolCli } from '../src/tools-live-artifacts-cli.js';

// Agents explore with `"$OD_NODE_BIN" "$OD_BIN" tools <group> --help`; a usage
// page asked for is a success, a bare group with no command is a usage error.
const tools = {
  'design-systems': runDesignSystemsToolCli,
  'live-artifacts': runLiveArtifactsToolCli,
  'deliverable-syntax': runDeliverableSyntaxToolCli,
  'design-intake': runDesignIntakeToolCli,
} as const;

describe('od tools <group> help', () => {
  let stdout: string[];
  beforeEach(() => {
    stdout = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { stdout.push(String(chunk)); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('help must not reach the daemon'); }));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  for (const [group, run] of Object.entries(tools)) {
    it(`${group}: --help and -h print usage and exit 0; no command exits 1`, async () => {
      for (const flag of ['--help', '-h']) {
        stdout = [];
        await expect(run([flag])).resolves.toMatchObject({ exitCode: 0 });
        expect(stdout.join('')).toMatch(/usage/i);
      }
      await expect(run([])).resolves.toMatchObject({ exitCode: 1 });
    });
  }
});
