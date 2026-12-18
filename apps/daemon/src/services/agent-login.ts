/**
 * Interactive agent login (Account & keys → Logins → "Sign in", `od auth login`).
 *
 * The agent's own login command runs in a throwaway Pod that mounts only
 * the requester's runtime home (`ExecutionIsolation.startLoginSubject`), so
 * the CLI writes its login file exactly where a run later materializes it. The
 * terminal is streamed to the client (device code, provider menu); keystrokes
 * come back as input. When the CLI exits, the file is read back through the
 * same fd-only path a run uses and stored on the hub under the requester's own
 * control key — after that every run gets it without an upload, and the
 * post-run write-back keeps the refreshed token current.
 *
 * Sessions are memory-only: one per (user, agent), bounded by a timeout, and
 * owned by this daemon process. Output is kept in a bounded backlog so a
 * client that connects late (or reconnects) still sees the device code.
 * Nothing here logs terminal output or file bytes.
 */
import { randomBytes } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';

import type { AgentLoginAgent, AgentLoginStatus, AgentLoginView, UserCredentialFilePutResponse } from '@open-design/contracts';

import type { HubHttpResult } from '../auth/hub-client.js';
import type { HubTarget } from '../auth/hub-target.js';
import type { ExecutionIsolation } from './execution-isolation/index.js';
import { readInteractiveLoginFile, snapshotLoginFile } from './login-files.js';
import { ensureUserRuntimeHomes } from './user-runtime-homes.js';
import { loginFilesEnabled } from './run-credentials.js';

/** Long enough for a device flow finished on a phone; short enough to bound a rw home mount. */
export const AGENT_LOGIN_TIMEOUT_MS = 10 * 60_000;
/** A finished session stays readable so the client can fetch its verdict. */
const FINISHED_RETENTION_MS = 5 * 60_000;
export const AGENT_LOGIN_BACKLOG_MAX_BYTES = 64 * 1024;

/**
 * Login argv inside the agent image.
 * - Codex: device auth prints a URL and a code and needs no TTY (plain
 *   `codex login` waits for a localhost callback a Pod never receives).
 * - Claude: `claude auth login` is an Ink TUI that prints a URL and asks for
 *   the code back, so it runs under `script` to get a pty whose keystrokes
 *   arrive through stdin. A fresh `script` pty is 0×0, which makes the TUI
 *   wrap after every character, so the pty is sized to the client's terminal
 *   before the CLI starts. It writes CLAUDE_CONFIG_DIR/.credentials.json.
 * - Cursor: `cursor-agent login` prints a URL and polls (the Pod sets
 *   NO_OPEN_BROWSER=1); no TTY or input needed. It writes
 *   $XDG_CONFIG_HOME/cursor/auth.json. Verified against CLI 2026.11.17.
 * - Antigravity: `agy login --no-browser` prints a Google OAuth URL and asks
 *   for the pasted authorization code (or callback URL) on stdin. Running
 *   under `script` provides a pty with echo and CR->NL translation for xterm
 *   input. With AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 (set on the login Pod), it
 *   writes $HOME/.gemini/antigravity-cli/antigravity-oauth-token. Verified
 *   against agy 1.6.0.
 */
export function agentLoginCommand(agent: AgentLoginAgent, size: { cols: number; rows: number }): string[] {
  if (agent === 'codex') return ['codex', 'login', '--device-auth'];
  if (agent === 'cursor-agent') return ['cursor-agent', 'login'];
  if (agent === 'antigravity') return ['script', '-qfec', `stty cols ${size.cols} rows ${size.rows}; exec agy login --no-browser`, '/dev/null'];
  return ['script', '-qfec', `stty cols ${size.cols} rows ${size.rows}; exec claude auth login`, '/dev/null'];
}

/** Terminal size used when the client does not report one. */
export const DEFAULT_LOGIN_TERMINAL = { cols: 100, rows: 24 } as const;

const clampSize = (size?: { cols?: unknown; rows?: unknown } | null) => {
  const n = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : d);
  return { cols: n(size?.cols, 40, 300, DEFAULT_LOGIN_TERMINAL.cols), rows: n(size?.rows, 10, 100, DEFAULT_LOGIN_TERMINAL.rows) };
};

export class AgentLoginError extends Error {
  constructor(readonly status: number, readonly code: 'ISOLATION_UNSUPPORTED_SURFACE' | 'LOGIN_DISABLED' | 'NOT_FOUND' | 'CONFLICT', message: string) {
    super(message);
  }
}

type Listener = (event: { kind: 'data'; id: number; data: string } | { kind: 'status'; view: AgentLoginView }) => void;

interface Session {
  key: string;
  hubUserId: string;
  agent: AgentLoginAgent;
  subject: string;
  target: HubTarget;
  child: ChildProcess;
  status: AgentLoginStatus;
  startedAt: number;
  expiresAt: number;
  before: string | null;
  failure?: AgentLoginView['failure'];
  file?: UserCredentialFilePutResponse;
  backlog: Array<{ id: number; data: string }>;
  backlogBytes: number;
  nextId: number;
  listeners: Set<Listener>;
  timers: NodeJS.Timeout[];
  cancelled: boolean;
  expired: boolean;
}

export interface AgentLoginDeps {
  dataDir: string;
  isolation: Pick<ExecutionIsolation, 'kind' | 'homeAccess' | 'startLoginSubject' | 'removeLoginSubject'>;
  /** `RunCredentialSource.forgetUser`: the next run re-reveals the new login. */
  invalidateCredentials: (hubUserId: string, agent?: string) => void;
  /** Same gate used when resolving login files for a run. */
  loginFiles?: boolean;
  timeoutMs?: number;
  now?: () => number;
}

export function createAgentLoginService(deps: AgentLoginDeps) {
  const sessions = new Map<string, Session>();
  const now = () => deps.now?.() ?? Date.now();
  const timeoutMs = deps.timeoutMs ?? AGENT_LOGIN_TIMEOUT_MS;
  const keyOf = (hubUserId: string, agent: AgentLoginAgent) => `${hubUserId}:${agent}`;

  const view = (s: Session): AgentLoginView => ({
    agent: s.agent,
    status: s.status,
    startedAt: new Date(s.startedAt).toISOString(),
    expiresAt: new Date(s.expiresAt).toISOString(),
    ...(s.failure ? { failure: s.failure } : {}),
    ...(s.file ? { file: s.file } : {}),
  });

  const emitStatus = (s: Session) => {
    const v = view(s);
    for (const l of s.listeners) l({ kind: 'status', view: v });
  };

  const pushOutput = (s: Session, chunk: string) => {
    if (!chunk) return;
    const entry = { id: s.nextId++, data: chunk };
    s.backlog.push(entry);
    s.backlogBytes += Buffer.byteLength(chunk);
    // What the user still needs is always the tail.
    while (s.backlogBytes > AGENT_LOGIN_BACKLOG_MAX_BYTES && s.backlog.length > 1) {
      s.backlogBytes -= Buffer.byteLength(s.backlog.shift()!.data);
    }
    for (const l of s.listeners) l({ kind: 'data', ...entry });
  };

  const finish = (s: Session, status: AgentLoginStatus, failure?: AgentLoginView['failure']) => {
    if (s.status !== 'running' && s.status !== 'saving') return;
    s.status = status;
    if (failure) s.failure = failure;
    for (const t of s.timers) clearTimeout(t);
    s.timers = [];
    emitStatus(s);
    const retain = setTimeout(() => {
      if (sessions.get(s.key) === s) sessions.delete(s.key);
    }, FINISHED_RETENTION_MS);
    retain.unref?.();
  };

  /** CLI exited: read the login file back and store it on the hub. */
  async function harvest(s: Session, code: number | null) {
    if (s.cancelled) return finish(s, 'cancelled');
    if (s.expired) return finish(s, 'expired');
    s.status = 'saving';
    emitStatus(s);
    const homes = ensureUserRuntimeHomes(deps.dataDir, s.hubUserId);
    let read;
    try {
      read = await readInteractiveLoginFile(homes, s.agent, s.before, deps.isolation.homeAccess(s.hubUserId, null));
    } catch {
      read = null;
    }
    if (!read || read.outcome === 'unchanged' || read.outcome === 'missing') {
      return finish(s, 'failed', { code: 'login_not_completed', message: code === 0 ? 'the login finished without writing a new login' : 'the login did not complete' });
    }
    if (read.outcome !== 'changed' || !read.value) {
      delete read.value;
      return finish(s, 'failed', { code: 'login_file_invalid', message: 'the login file the CLI wrote is not usable' });
    }
    const value = read.value.toString('utf8');
    delete read.value;
    let result: HubHttpResult;
    try {
      result = await s.target.hub.credentialFilePut(s.target.controlKey, read.spec.agent, read.spec.fileKey, { value, method: read.spec.method });
    } catch {
      return finish(s, 'failed', { code: 'hub_rejected', message: 'the login could not be saved to your account' });
    }
    if (result.status === 401) s.target.onUnauthorized();
    if (result.status < 200 || result.status >= 300) {
      return finish(s, 'failed', { code: 'hub_rejected', message: `the login could not be saved to your account (${result.status})` });
    }
    const body = (result as { body?: unknown }).body as Record<string, unknown> | undefined;
    s.file = {
      agent: read.spec.agent,
      fileKey: read.spec.fileKey,
      method: read.spec.method,
      bytes: typeof body?.bytes === 'number' ? body.bytes : Buffer.byteLength(value),
      fingerprintTail: typeof body?.fingerprintTail === 'string' ? body.fingerprintTail : '',
      revision: typeof body?.revision === 'number' ? body.revision : 0,
      updatedAt: typeof body?.updatedAt === 'string' ? body.updatedAt : new Date(now()).toISOString(),
      updatedBy: 'control',
      disabledReason: null,
      created: body?.created === true,
    };
    deps.invalidateCredentials(s.hubUserId, s.agent);
    finish(s, 'succeeded');
  }

  return {
    get(hubUserId: string, agent: AgentLoginAgent): AgentLoginView | null {
      const s = sessions.get(keyOf(hubUserId, agent));
      return s ? view(s) : null;
    },

    /** Starts a login, or answers the one already running for this user and agent. */
    async start(target: HubTarget, agent: AgentLoginAgent, size?: { cols?: unknown; rows?: unknown } | null): Promise<AgentLoginView> {
      if (!(deps.loginFiles ?? loginFilesEnabled())) {
        throw new AgentLoginError(424, 'LOGIN_DISABLED', 'agent login files are disabled on this daemon');
      }
      if (!deps.isolation.startLoginSubject || deps.isolation.kind !== 'kubernetes') {
        throw new AgentLoginError(403, 'ISOLATION_UNSUPPORTED_SURFACE', 'interactive login needs Kubernetes execution isolation');
      }
      const key = keyOf(target.hubUserId, agent);
      const existing = sessions.get(key);
      if (existing && (existing.status === 'running' || existing.status === 'saving')) return view(existing);
      const homes = ensureUserRuntimeHomes(deps.dataDir, target.hubUserId);
      const before = await snapshotLoginFile(homes, agent, deps.isolation.homeAccess(target.hubUserId, null)).catch(() => null);
      const subject = `loom-login-${agent}-${randomBytes(12).toString('hex')}`;
      const child = deps.isolation.startLoginSubject({ hubUserId: target.hubUserId, name: subject, command: agentLoginCommand(agent, clampSize(size)) });
      if (!child) throw new AgentLoginError(403, 'ISOLATION_UNSUPPORTED_SURFACE', 'interactive login needs Kubernetes execution isolation');
      const startedAt = now();
      const s: Session = {
        key, hubUserId: target.hubUserId, agent, subject, target, child,
        status: 'running', startedAt, expiresAt: startedAt + timeoutMs, before,
        backlog: [], backlogBytes: 0, nextId: 1, listeners: new Set(), timers: [], cancelled: false, expired: false,
      };
      sessions.set(key, s);
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => pushOutput(s, chunk));
      child.stderr?.on('data', (chunk: string) => pushOutput(s, chunk));
      child.stdin?.on('error', () => {});
      let exited = false;
      const onExit = (code: number | null) => {
        if (exited) return;
        exited = true;
        void deps.isolation.removeLoginSubject?.(subject).catch(() => {});
        void harvest(s, code);
      };
      child.on('exit', (code) => onExit(code));
      child.on('error', () => {
        if (exited) return;
        exited = true;
        void deps.isolation.removeLoginSubject?.(subject).catch(() => {});
        finish(s, 'failed', { code: 'subject_failed', message: 'the login Pod could not start' });
      });
      const expiry = setTimeout(() => {
        s.expired = true;
        // The creation bridge must receive the Pod UID before its process can be killed.
        void (async () => {
          try { await deps.isolation.removeLoginSubject?.(subject); }
          finally { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
        })().catch(() => {});
      }, timeoutMs);
      expiry.unref?.();
      s.timers.push(expiry);
      return view(s);
    },

    input(hubUserId: string, agent: AgentLoginAgent, data: string): boolean {
      const s = sessions.get(keyOf(hubUserId, agent));
      if (!s || s.status !== 'running' || !s.child.stdin || s.child.stdin.destroyed) return false;
      s.child.stdin.write(data);
      return true;
    },

    async cancel(hubUserId: string, agent: AgentLoginAgent): Promise<AgentLoginView | null> {
      const s = sessions.get(keyOf(hubUserId, agent));
      if (!s) return null;
      if (s.status === 'running') {
        s.cancelled = true;
        await deps.isolation.removeLoginSubject?.(s.subject);
        try { s.child.kill('SIGKILL'); } catch { /* already gone */ }
      }
      return view(s);
    },

    /**
     * Subscribe to a session: replays output after `afterId`, then the
     * current status, then live events. Returns the unsubscribe function, or
     * null when there is no session.
     */
    subscribe(hubUserId: string, agent: AgentLoginAgent, afterId: number, listener: Listener): (() => void) | null {
      const s = sessions.get(keyOf(hubUserId, agent));
      if (!s) return null;
      for (const entry of s.backlog) if (entry.id > afterId) listener({ kind: 'data', ...entry });
      listener({ kind: 'status', view: view(s) });
      s.listeners.add(listener);
      return () => { s.listeners.delete(listener); };
    },

    async shutdown(): Promise<void> {
      for (const s of sessions.values()) {
        if (s.status === 'running') {
          s.cancelled = true;
          await deps.isolation.removeLoginSubject?.(s.subject);
        }
      }
    },
  };
}

export type AgentLoginService = ReturnType<typeof createAgentLoginService>;
