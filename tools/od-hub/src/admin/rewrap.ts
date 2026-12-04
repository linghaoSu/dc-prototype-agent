import { existsSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { parseHubConfig } from '../server/config.js';
import {
  REWRAP_BATCH_DEFAULT,
  REWRAP_BATCH_MAX,
  REWRAP_BATCH_MIN,
  RewrapError,
  SecretRewrapService,
  type RewrapKeyReport,
  type RewrapReport,
} from '../server/secret-rewrap-service.js';
import { SqliteHubStore } from '../server/sqlite-store.js';
import { createTokenCipher } from '../server/token-cipher.js';

/**
 * `od-hub admin rewrap --sqlite <path> [--from <keyId>]... [--to current] [--batch N] [--dry-run] [--json]`
 *
 * Offline operator command (F13d §3.1): runs in the hub's own environment with
 * the same `TOKEN_ENC_KEY` / `TOKEN_ENC_KEYS_PREVIOUS`, opens the SQLite file
 * directly (WAL + busy_timeout + per-row CAS make it safe beside a live hub) and
 * re-seals `user_secrets` rows from retired key ids to the current key.
 *
 * Exit codes: 0 done (every targeted key `after === 0`, no failures, no rows
 * under an unloadable key); 3 rows remain — the scriptable gate before editing
 * `TOKEN_ENC_KEYS_PREVIOUS`; 1 refusal; 2 usage.
 */
export const REWRAP_USAGE = `Usage:
  od-hub admin rewrap --sqlite <path> [--from <keyId>]... [--to current] [--batch N] [--dry-run] [--json]

Options:
  --sqlite     Existing SQLite file of the hub (required; never created here; the memory store cannot be rotated)
  --from       Retired key id to rewrap from (repeatable). Default: every key id
               present in user_secrets other than the current one
  --to         Only "current" is accepted (the cipher writes the current key only)
  --batch      Rows per page, ${REWRAP_BATCH_MIN}..${REWRAP_BATCH_MAX} (default ${REWRAP_BATCH_DEFAULT})
  --dry-run    Count and report; write nothing (no envelopes, no audit rows)
  --json       One-line RewrapReport plus ok:boolean

Exit codes: 0 done, 3 rows remain (failed rows or unloadable key ids), 1 refused, 2 usage.
`;

export interface RewrapCommandIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

interface RewrapArgs {
  sqlite: string;
  from: string[] | 'all-retired';
  batch: number;
  dryRun: boolean;
  json: boolean;
}

class UsageError extends Error {}

function parseRewrapArgs(argv: string[]): RewrapArgs {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        sqlite: { type: 'string' },
        from: { type: 'string', multiple: true },
        to: { type: 'string' },
        batch: { type: 'string' },
        'dry-run': { type: 'boolean' },
        json: { type: 'boolean' },
      },
    }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const sqlite = values.sqlite?.trim() ?? '';
  if (!sqlite || sqlite === ':memory:') throw new UsageError('--sqlite <path> is required (the memory store cannot be rotated)');
  // The command is the scriptable gate before a key is deleted: a mistyped
  // path must fail loudly instead of opening (and creating) an empty database
  // whose 'nothing to rewrap' verdict would look like success.
  if (!existsSync(sqlite) || !statSync(sqlite).isFile()) throw new UsageError(`--sqlite ${sqlite} does not exist; this command never creates a database`);
  if (values.to !== undefined && values.to !== 'current') throw new UsageError('--to accepts only "current"');
  const batch = values.batch === undefined ? REWRAP_BATCH_DEFAULT : Number.parseInt(values.batch, 10);
  if (!Number.isInteger(batch) || batch < REWRAP_BATCH_MIN || batch > REWRAP_BATCH_MAX || !/^\d+$/.test(values.batch ?? String(batch))) {
    throw new UsageError(`--batch must be an integer between ${REWRAP_BATCH_MIN} and ${REWRAP_BATCH_MAX}`);
  }
  const from = (values.from ?? []).map((id) => id.trim()).filter((id) => id.length > 0);
  return { sqlite, from: from.length > 0 ? from : 'all-retired', batch, dryRun: values['dry-run'] === true, json: values.json === true };
}

function verdict(report: RewrapReport): { ok: boolean; line: string } {
  const unloadable = report.perKey.filter((k) => !k.loadable && k.before > 0);
  const failed = report.perKey.reduce((n, k) => n + k.failed.length, 0);
  if (report.remaining === 0 && failed === 0) {
    const attempted = report.perKey.some((k) => k.before > 0);
    return {
      ok: true,
      line: report.dryRun
        ? (attempted ? `dry run: ${report.perKey.reduce((n, k) => n + k.before, 0)} row(s) would be rewrapped.` : 'dry run: nothing to rewrap.')
        : (attempted ? 'done: no rows remain under a retired key; safe to remove the retired key(s) from TOKEN_ENC_KEYS_PREVIOUS.' : 'nothing to rewrap: every row is already under the current key.'),
    };
  }
  const parts: string[] = [`${report.remaining} row(s) remain under a retired key`];
  if (failed > 0) parts.push(`${failed} failed row(s) — those users see the secret as unavailable and must re-enter it`);
  if (unloadable.length > 0) parts.push(`NOT LOADABLE: ${unloadable.map((k) => `${k.fromKeyId} (${k.before})`).join(', ')} — add to TOKEN_ENC_KEYS_PREVIOUS`);
  return { ok: false, line: `${report.dryRun ? 'dry run: ' : ''}${parts.join('; ')}.` };
}

function humanTable(report: RewrapReport, currentKeyId: string): string {
  const cols: Array<[string, (k: RewrapKeyReport) => string]> = [
    ['from', (k) => k.fromKeyId],
    ['loadable', (k) => (k.loadable ? 'yes' : 'NOT LOADABLE')],
    ['before', (k) => String(k.before)],
    ['rewrapped', (k) => String(k.rewrapped)],
    ['changed', (k) => String(k.changed)],
    ['missing', (k) => String(k.missing)],
    ['failed', (k) => String(k.failed.length)],
    ['after', (k) => String(k.after)],
  ];
  const rows = report.perKey.map((k) => cols.map(([, f]) => f(k)));
  const widths = cols.map(([h], i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ');
  const out: string[] = [];
  out.push(`rewrap ${report.dryRun ? '(dry run) ' : ''}-> current key ${currentKeyId}`);
  out.push(line(cols.map(([h]) => h)));
  if (rows.length === 0) out.push('(no rows under a retired key)');
  for (const r of rows) out.push(line(r));
  for (const k of report.perKey) {
    for (const f of k.failed) out.push(`  failed ${f.userId}/${f.name}: ${f.reason}`);
  }
  out.push('');
  out.push('oauth_grants by key id (not rewrapped; re-sealed on token refresh):');
  if (report.oauthGrantsByKeyId.length === 0) out.push('  (none)');
  for (const g of report.oauthGrantsByKeyId) out.push(`  ${g.keyId ?? '(null)'}: ${g.count}`);
  return `${out.join('\n')}\n`;
}

export async function runRewrapCommand(argv: string[], env: NodeJS.ProcessEnv, io: RewrapCommandIo): Promise<number> {
  let args: RewrapArgs;
  try {
    args = parseRewrapArgs(argv);
  } catch (error) {
    io.stderr(`od-hub admin rewrap: ${error instanceof Error ? error.message : String(error)}\n${REWRAP_USAGE}`);
    return 2;
  }
  // Refuse before the store is opened (W4).
  let config;
  try {
    config = parseHubConfig(env);
  } catch (error) {
    io.stderr(`od-hub admin rewrap: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (!config.tokenEncKey) {
    io.stderr('od-hub admin rewrap: refused (token_enc_key_required): TOKEN_ENC_KEY is not set; the current key is what rows are rewrapped to.\n');
    return 1;
  }
  const cipher = createTokenCipher({ current: config.tokenEncKey, previous: config.tokenEncKeysPrevious });
  io.stderr(`[od-hub] token cipher: current ${cipher.keyId}, previous [${cipher.keyIds.slice(1).join(', ')}]\n`);
  if (args.from !== 'all-retired') {
    for (const from of args.from) {
      if (from === cipher.keyId) return refuse(io, new RewrapError('from_is_current', from));
      if (!cipher.canDecrypt(from)) return refuse(io, new RewrapError('from_key_not_loadable', from));
    }
  }

  const store = new SqliteHubStore(args.sqlite);
  try {
    const service = new SecretRewrapService({ store, cipher, now: () => new Date(), log: (line) => io.stderr(`${line}\n`) });
    let report: RewrapReport;
    try {
      report = await service.rewrap({ fromKeyIds: args.from, toKeyId: 'current', batch: args.batch, dryRun: args.dryRun, source: 'cli' });
    } catch (error) {
      if (error instanceof RewrapError) return refuse(io, error);
      throw error;
    }
    const { ok, line } = verdict(report);
    if (args.json) {
      io.stdout(`${JSON.stringify({ ...report, ok })}\n`);
    } else {
      io.stdout(humanTable(report, cipher.keyId));
      io.stdout(`${line}\n`);
    }
    return ok ? 0 : 3;
  } finally {
    await store.close();
  }
}

function refuse(io: RewrapCommandIo, error: RewrapError): number {
  io.stderr(`od-hub admin rewrap: refused (${error.reason})${error.keyId ? `: key ${error.keyId}` : ''}${error.reason === 'from_key_not_loadable' ? ' is not TOKEN_ENC_KEY nor listed in TOKEN_ENC_KEYS_PREVIOUS' : ''}\n`);
  return 1;
}
