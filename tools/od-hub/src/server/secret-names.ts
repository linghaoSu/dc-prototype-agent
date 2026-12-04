/**
 * Shared secret-name grammar and the pure reveal-body parser (F11a §2, F14b §3.1).
 *
 * The fixed set mirrors `CREDENTIAL_ENV_NAMES ∪ HUB_ONLY_REVEAL_NAMES` in
 * `@open-design/contracts`; the hub must not import that package (root
 * AGENTS.md boundary: od-hub is a zero-dependency tool), so parity is asserted
 * over the wire in `e2e/tests/collab/hub-secret-catalog-parity.test.ts`.
 *
 * Purpose fields carried on a reveal are claims the daemon records for later
 * reconstruction of "which run read which secret"; they are never
 * authorization inputs (F14b L2).
 */

export const FIXED_SECRET_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CODEX_API_KEY', 'CURSOR_API_KEY', 'GITLAB_ACCESS_TOKEN', 'OPENAI_API_KEY'] as const; // sorted
export const SECRET_NAME_PREFIXES = ['BYOK_API_KEY:', 'MEDIA_API_KEY:'] as const;
export const SECRET_ID_PATTERN = /^[a-z0-9-]{1,32}$/;
export const MAX_SECRET_VALUE = 4096;
export const MAX_SECRET_NAME = 64;
export const MAX_REVEAL_NAMES = 32;
export const REVEAL_PURPOSE_KINDS = ['run', 'sync', 'routine', 'media', 'memory', 'gitlab'] as const;
/**
 * F14b: the pseudo-secret name a `kind:'gitlab'` reveal leases. It is a fixed
 * name for grammar purposes (`isSecretName` accepts it) but is never stored:
 * `PUT/DELETE /me/secrets/GITLAB_ACCESS_TOKEN` answer `reserved_secret_name`.
 */
export const GITLAB_ACCESS_TOKEN_NAME = 'GITLAB_ACCESS_TOKEN';
/** The one-word claims a lease may carry; the enum is closed so audit filters stay clean. */
export const GITLAB_OPERATIONS = ['clone', 'fetch', 'push', 'publish', 'approve', 'merge', 'resolve', 'tag', 'pages', 'api', 'read'] as const;
/**
 * #27: what an agent read lease (`operation:'read'`) says it is about to do.
 * Mirrors `GitLabReadVerb` in `@open-design/contracts` (zero-dependency hub).
 */
export const GITLAB_READ_VERBS = ['resolve', 'refs', 'tree', 'read', 'clone', 'issue', 'mr'] as const;

export type FixedSecretName = (typeof FIXED_SECRET_NAMES)[number];
export type RevealPurposeKind = (typeof REVEAL_PURPOSE_KINDS)[number];
export type GitLabOperation = (typeof GITLAB_OPERATIONS)[number];
export type GitLabReadVerb = (typeof GITLAB_READ_VERBS)[number];

export type ParsedSecretName = { kind: 'fixed' } | { kind: 'byok' | 'media'; id: string };

export interface RevealPurpose {
  kind: RevealPurposeKind;
  daemonInstanceId: string;
  runId?: string;
  agentId?: string;
  /** F14b, `kind:'gitlab'` only. */
  operation?: GitLabOperation;
  /** OD project id (not a GitLab numeric id); recorded, never interpreted. */
  projectId?: string;
  /** Git ref the daemon says it is acting on; recorded verbatim, never interpreted. */
  ref?: string;
  /** Last 4 chars of a token GitLab just rejected; compared to the current tail before any forced refresh (B2). */
  rejectedTokenTail?: string;
  /** #27, `operation:'read'` only: GitLab numeric id of the repository being read. */
  targetRepositoryId?: number;
  /** #27, `operation:'read'` only: `path_with_namespace` when the daemon reaches it by path. */
  targetRepositoryPath?: string;
  /** #27, `operation:'read'` only (required there). */
  verb?: GitLabReadVerb;
}

export type ParsedRevealBody =
  | { names: string[]; purpose: RevealPurpose }
  | { error: 'invalid_request' }
  | { error: 'invalid_secret_name'; names: string[] };

const FIXED = new Set<string>(FIXED_SECRET_NAMES);
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const PRINTABLE_128 = /^[\x21-\x7e]{1,128}$/;
const PRINTABLE_64 = /^[\x21-\x7e]{1,64}$/;
const PROJECT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const REF_PATTERN = /^[\x21-\x7e]{1,256}$/;
const TAIL_PATTERN = /^[A-Za-z0-9_-]{4}$/;
const REPOSITORY_PATH_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/;
const READ_CLAIM_FIELDS = ['targetRepositoryId', 'targetRepositoryPath', 'verb'] as const;

/** A GitLab `path_with_namespace` claim: ≥2 segments, ≤256 chars, no `..`. */
export function isValidRepositoryPathClaim(value: string): boolean {
  return value.length <= 256 && REPOSITORY_PATH_PATTERN.test(value) && !value.split('/').includes('..');
}

/** Exactly one colon for prefixed names; total length <= 64; fixed names must match byte-for-byte. */
export function parseSecretName(raw: string): ParsedSecretName | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_SECRET_NAME) return null;
  if (FIXED.has(raw)) return { kind: 'fixed' };
  const colon = raw.indexOf(':');
  if (colon === -1 || raw.indexOf(':', colon + 1) !== -1) return null;
  const prefix = raw.slice(0, colon + 1);
  const id = raw.slice(colon + 1);
  if (!SECRET_ID_PATTERN.test(id)) return null;
  if (prefix === 'BYOK_API_KEY:') return { kind: 'byok', id };
  if (prefix === 'MEDIA_API_KEY:') return { kind: 'media', id };
  return null;
}

export function isSecretName(raw: string): boolean {
  return parseSecretName(raw) !== null;
}

/** F14b B13: a grammar-valid name that can never hold a stored value. */
export function isReservedSecretName(raw: string): boolean {
  return raw === GITLAB_ACCESS_TOKEN_NAME;
}

/** Last 4 chars of a value of 8+ chars, else ''. The only plaintext-derived datum that leaves the cipher boundary. */
export function tailOf(value: string): string {
  return value.length >= 8 ? value.slice(-4) : '';
}

/** A string of 1..4096 UTF-16 units with no C0/DEL control characters. No trimming: the value is stored as sent. */
export function isValidSecretValue(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= MAX_SECRET_VALUE && !CONTROL_CHARS.test(v);
}

/** `ref` grammar: printable ASCII, no `..`, no leading `-`. */
export function isValidGitLabRef(ref: string): boolean {
  return REF_PATTERN.test(ref) && !ref.includes('..') && !ref.startsWith('-');
}

/**
 * Validate a reveal request body. Names are checked before purpose so a bad
 * name is always reported as such; duplicates collapse and the result is
 * byte-sorted. Unknown purpose keys are dropped, never stored.
 *
 * F14b: `kind:'gitlab'` ⇔ `GITLAB_ACCESS_TOKEN ∈ names`; `operation` is
 * required under that kind; the four lease fields are invalid under any other
 * kind (kind-scoped so the audit filter stays clean).
 */
/**
 * F15: the purpose object alone (credential-file reveal / write-back carry no
 * `names`). Only the four generic fields; lease fields are refused.
 */
export function parseRunPurpose(rawPurpose: unknown): RevealPurpose | null {
  if (!rawPurpose || typeof rawPurpose !== 'object' || Array.isArray(rawPurpose)) return null;
  const p = rawPurpose as Record<string, unknown>;
  if (typeof p.kind !== 'string' || !(REVEAL_PURPOSE_KINDS as readonly string[]).includes(p.kind) || p.kind === 'gitlab') return null;
  if (typeof p.daemonInstanceId !== 'string' || !PRINTABLE_128.test(p.daemonInstanceId)) return null;
  if (p.runId !== undefined && (typeof p.runId !== 'string' || !PRINTABLE_128.test(p.runId))) return null;
  if (p.agentId !== undefined && (typeof p.agentId !== 'string' || !PRINTABLE_64.test(p.agentId))) return null;
  if (p.operation !== undefined || p.projectId !== undefined || p.ref !== undefined || p.rejectedTokenTail !== undefined) return null;
  if (READ_CLAIM_FIELDS.some((field) => p[field] !== undefined)) return null;
  const purpose: RevealPurpose = { kind: p.kind as RevealPurposeKind, daemonInstanceId: p.daemonInstanceId };
  if (typeof p.runId === 'string') purpose.runId = p.runId;
  if (typeof p.agentId === 'string') purpose.agentId = p.agentId;
  return purpose;
}

export function parseRevealBody(body: Record<string, unknown>): ParsedRevealBody {
  const rawNames = body.names;
  if (!Array.isArray(rawNames) || rawNames.length < 1 || rawNames.length > MAX_REVEAL_NAMES) return { error: 'invalid_request' };
  if (!rawNames.every((name): name is string => typeof name === 'string')) return { error: 'invalid_request' };
  const names = [...new Set(rawNames)].sort();
  const offenders = names.filter((name) => !isSecretName(name));
  if (offenders.length > 0) return { error: 'invalid_secret_name', names: offenders };
  const rawPurpose = body.purpose;
  if (!rawPurpose || typeof rawPurpose !== 'object' || Array.isArray(rawPurpose)) return { error: 'invalid_request' };
  const p = rawPurpose as Record<string, unknown>;
  if (typeof p.kind !== 'string' || !(REVEAL_PURPOSE_KINDS as readonly string[]).includes(p.kind)) return { error: 'invalid_request' };
  if (typeof p.daemonInstanceId !== 'string' || !PRINTABLE_128.test(p.daemonInstanceId)) return { error: 'invalid_request' };
  if (p.runId !== undefined && (typeof p.runId !== 'string' || !PRINTABLE_128.test(p.runId))) return { error: 'invalid_request' };
  if (p.agentId !== undefined && (typeof p.agentId !== 'string' || !PRINTABLE_64.test(p.agentId))) return { error: 'invalid_request' };
  const purpose: RevealPurpose = { kind: p.kind as RevealPurposeKind, daemonInstanceId: p.daemonInstanceId };
  if (typeof p.runId === 'string') purpose.runId = p.runId;
  if (typeof p.agentId === 'string') purpose.agentId = p.agentId;

  const leasesGitLab = names.includes(GITLAB_ACCESS_TOKEN_NAME);
  if (purpose.kind === 'gitlab') {
    if (!leasesGitLab) return { error: 'invalid_request' };
    if (typeof p.operation !== 'string' || !(GITLAB_OPERATIONS as readonly string[]).includes(p.operation)) return { error: 'invalid_request' };
    purpose.operation = p.operation as GitLabOperation;
    if (p.projectId !== undefined) {
      if (typeof p.projectId !== 'string' || !PROJECT_ID_PATTERN.test(p.projectId)) return { error: 'invalid_request' };
      purpose.projectId = p.projectId;
    }
    if (p.ref !== undefined) {
      if (typeof p.ref !== 'string' || !isValidGitLabRef(p.ref)) return { error: 'invalid_request' };
      purpose.ref = p.ref;
    }
    if (p.rejectedTokenTail !== undefined) {
      if (typeof p.rejectedTokenTail !== 'string' || !TAIL_PATTERN.test(p.rejectedTokenTail)) return { error: 'invalid_request' };
      purpose.rejectedTokenTail = p.rejectedTokenTail;
    }
    if (purpose.operation === 'read') {
      // #27 §6: a read lease names what it reads. `resolve` may precede knowing the
      // repository (a suffix search); every other verb names it by id or by path.
      if (typeof p.verb !== 'string' || !(GITLAB_READ_VERBS as readonly string[]).includes(p.verb)) return { error: 'invalid_request' };
      purpose.verb = p.verb as GitLabReadVerb;
      if (p.targetRepositoryId !== undefined) {
        if (typeof p.targetRepositoryId !== 'number' || !Number.isSafeInteger(p.targetRepositoryId) || p.targetRepositoryId <= 0) return { error: 'invalid_request' };
        purpose.targetRepositoryId = p.targetRepositoryId;
      }
      if (p.targetRepositoryPath !== undefined) {
        if (typeof p.targetRepositoryPath !== 'string' || !isValidRepositoryPathClaim(p.targetRepositoryPath)) return { error: 'invalid_request' };
        purpose.targetRepositoryPath = p.targetRepositoryPath;
      }
      if (purpose.verb !== 'resolve' && purpose.targetRepositoryId === undefined && purpose.targetRepositoryPath === undefined) return { error: 'invalid_request' };
    } else if (READ_CLAIM_FIELDS.some((field) => p[field] !== undefined)) {
      return { error: 'invalid_request' };
    }
  } else {
    if (leasesGitLab) return { error: 'invalid_request' };
    if (p.operation !== undefined || p.projectId !== undefined || p.ref !== undefined || p.rejectedTokenTail !== undefined) return { error: 'invalid_request' };
    if (READ_CLAIM_FIELDS.some((field) => p[field] !== undefined)) return { error: 'invalid_request' };
  }
  return { names, purpose };
}
