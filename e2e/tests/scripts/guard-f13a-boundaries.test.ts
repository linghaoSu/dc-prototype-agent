// F13a §8.3 G1 — the `media provider config readers` guard rule (invariant M1):
// the unscoped reader, the shared `media-config.json` literal and the masked
// reader stay inside `services/media-credentials.ts`; `cli.ts` never imports
// `./media/config.js`.

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";

import { mediaProviderConfigReaderViolations } from "../../../scripts/guard.ts";

const sources = (entries: Record<string, string>) => new Map(Object.entries(entries));
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("media provider config readers (F13a M1)", () => {
  test("flags a route calling readProviderCredentialUnscoped(", () => {
    const violations = mediaProviderConfigReaderViolations(sources({
      "apps/daemon/src/routes/foo.ts": "const cred = await readProviderCredentialUnscoped(PROJECT_ROOT, 'openai');\n",
    }));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("apps/daemon/src/routes/foo.ts:1");
    expect(violations[0]).toContain("services/media-credentials.ts");
  });

  test("flags a route naming the media-config.json literal", () => {
    const violations = mediaProviderConfigReaderViolations(sources({
      "apps/daemon/src/routes/foo.ts": "const file = path.join(dir, 'media-config.json');\n",
    }));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("media-config.json literal");
  });

  test("flags memory-llm calling readMaskedConfig( or importing it", () => {
    expect(mediaProviderConfigReaderViolations(sources({
      "apps/daemon/src/memory-llm.ts": "const masked = await readMaskedConfig(projectRoot);\n",
    }))).toHaveLength(1);
    expect(mediaProviderConfigReaderViolations(sources({
      "apps/daemon/src/routes/media.ts": "import { readMaskedConfig } from '../media/config.js';\n",
    }))).toHaveLength(1);
  });

  test("flags cli.ts importing ./media/config.js", () => {
    const violations = mediaProviderConfigReaderViolations(sources({
      "apps/daemon/src/cli.ts": "import { mediaConfigDir } from './media/config.js';\n",
    }));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("cli.ts imports ./media/config.js");
  });

  test("accepts the seam, the allowlisted file-literal sites, comment lines, tests and other apps", () => {
    expect(mediaProviderConfigReaderViolations(sources({
      "apps/daemon/src/media/config.ts": "export async function readProviderCredentialUnscoped() {}\nconst f = 'media-config.json';\nexport async function readMaskedConfig() {}\n",
      "apps/daemon/src/services/media-credentials.ts": "import { readMaskedConfig, readProviderCredentialUnscoped } from '../media/config.js';\nawait readMaskedConfig(root);\n",
      "apps/daemon/src/services/execution-isolation/projection.ts": "const MEDIA = 'media-config.json';\n",
      "apps/daemon/src/services/execution-isolation/kubernetes.ts": "fs.readFileSync(path.join(dir, 'media-config.json'));\n",
      "apps/daemon/src/migration/legacy-data-migrator.ts": "  'media-config.json',\n",
      "apps/daemon/src/routes/bar.ts": "// readProviderCredentialUnscoped( used to live here\n * media-config.json is masked\n/* readMaskedConfig( */\n",
      "apps/daemon/tests/foo.test.ts": "readProviderCredentialUnscoped(root, 'openai'); readMaskedConfig(root); 'media-config.json';\n",
      "apps/web/src/x.ts": "readMaskedConfig(root);\n",
    }))).toEqual([]);
  });

  test("the real daemon source keeps the media credential path inside the seam", async () => {
    const root = path.join(repoRoot, "apps", "daemon", "src");
    const collected = new Map<string, string>();
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.name.endsWith(".ts")) {
          collected.set(path.relative(repoRoot, full).split(path.sep).join("/"), await readFile(full, "utf8"));
        }
      }
    };
    await walk(root);
    expect(collected.size).toBeGreaterThan(100);
    expect(mediaProviderConfigReaderViolations(collected)).toEqual([]);
  }, 60_000);
});
