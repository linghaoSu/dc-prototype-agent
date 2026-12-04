/**
 * Storage for Feishu account links (docs/next/feishu.md §2). A separate
 * interface from `HubStore` so stores that predate Feishu (test doubles in
 * e2e) keep compiling; both hub stores expose one as `feishuLinks`, and the server
 * turns the feature off when its store does not.
 *
 * Blobs are opaque here: `accessTokenEnc`, `refreshTokenEnc` and `verifierEnc`
 * are TokenCipher envelopes sealed by `FeishuLinkService`.
 */

export type FeishuLinkStatusValue = 'linked' | 'needs_reauth';

export type FeishuReauthReason = 'refresh_rejected' | 'refresh_expired' | 'key_unavailable' | 'app_changed' | 'app_secret_rejected';

/** Why a QR link's USER authorization needs a new scan (specs/current/feishu-requirements.md §2). */
export type FeishuUserAuthReason = 'refresh_rejected' | 'refresh_expired' | 'key_unavailable';

/** `qr_app`: personal agent app from the QR registration flow; `oauth`: the deployment's self-built app. */
export type FeishuLinkMethod = 'qr_app' | 'oauth';

export type FeishuTenantBrand = 'feishu' | 'lark';

export interface FeishuLinkRow {
  userId: string;
  method: FeishuLinkMethod;
  tenantBrand: FeishuTenantBrand;
  /** `qr_app`: the user's own app (client_id); `oauth`: the deployment app. */
  appId: string;
  /** `qr_app` only: sealed client_secret of the user's app. */
  appSecretEnc: Buffer | null;
  openId: string;
  unionId: string | null;
  tenantKey: string | null;
  name: string | null;
  avatarUrl: string | null;
  email: string | null;
  /** Space-separated scopes Feishu granted (`oauth`); '' for `qr_app`. */
  scope: string;
  /** `oauth` only. */
  accessTokenEnc: Buffer | null;
  refreshTokenEnc: Buffer | null;
  keyId: string;
  accessExpiresAt: string | null;
  refreshExpiresAt: string | null;
  status: FeishuLinkStatusValue;
  reauthReason: FeishuReauthReason | null;
  revision: number;
  linkedAt: string;
  updatedAt: string;
  /** `qr_app` only: the user authorization needs a new scan (the app link itself may be fine). */
  userAuthReason: FeishuUserAuthReason | null;
  /** `qr_app` only: when the current user authorization was granted. */
  userAuthorizedAt: string | null;
}

export type PutFeishuLinkInput = Omit<FeishuLinkRow, 'status' | 'reauthReason' | 'revision' | 'linkedAt' | 'updatedAt' | 'userAuthReason' | 'userAuthorizedAt'>;

/** A user authorization (second device flow) stored on a `qr_app` row. */
export interface FeishuUserAuthInput {
  accessTokenEnc: Buffer;
  refreshTokenEnc: Buffer | null;
  /** Re-sealed under `keyId` together with the tokens (one key id per row). */
  appSecretEnc: Buffer;
  keyId: string;
  accessExpiresAt: string;
  refreshExpiresAt: string | null;
  scope: string;
  unionId: string | null;
  tenantKey: string | null;
  name: string | null;
  avatarUrl: string | null;
}

export type PutFeishuUserAuthOutcome =
  | { kind: 'ok'; row: FeishuLinkRow; previous: FeishuLinkRow }
  /** `unionId` already belongs to another hub user's row. */
  | { kind: 'linked_elsewhere'; otherUserId: string }
  /** Feishu reported no `union_id`: the one-person-one-account check cannot run. */
  | { kind: 'no_union_id' }
  /** The row vanished or changed (CAS). */
  | { kind: 'conflict' };

export type PutFeishuLinkOutcome =
  | { kind: 'ok'; row: FeishuLinkRow; previous: FeishuLinkRow | null }
  | { kind: 'linked_elsewhere'; otherUserId: string };

export interface FeishuTokenPatch {
  /** `qr_app`: the app secret re-sealed under `keyId` (null keeps the stored one; oauth rows). */
  appSecretEnc?: Buffer | null;
  accessTokenEnc: Buffer | null;
  refreshTokenEnc: Buffer | null;
  keyId: string;
  accessExpiresAt: string;
  refreshExpiresAt: string | null;
  scope: string;
}

export interface FeishuLinkStateRow {
  /** sha256 hex of the state handed to the browser. */
  stateHash: string;
  userId: string;
  verifierEnc: Buffer;
  keyId: string;
  /** Space-separated scopes requested. */
  scope: string;
  createdAt: string;
  expiresAt: string;
}

/** specs/current/feishu-requirements.md §4: the writer's per-document memory. */
export interface FeishuDocSectionBase {
  heading: string;
  fp: string;
  bodyFp: string;
}

export interface FeishuDocSnapshotRecord {
  nodeToken: string;
  docToken: string;
  complete: boolean;
}

export interface FeishuDocState {
  docToken: string;
  sections: Record<string, FeishuDocSectionBase>;
  snapshots: Record<string, FeishuDocSnapshotRecord>;
  updatedBy: string | null;
  updatedAt: string;
}

/** specs/current/feishu-requirements.md §3a. `parentNodeToken: null` = the whole space. */
export interface FeishuWriteAllowEntry {
  spaceId: string;
  parentNodeToken: string | null;
  addedBy: string | null;
  addedAt: string;
}

export interface FeishuProjectTarget {
  projectKey: string;
  spaceId: string;
  parentNodeToken: string;
  setBy: string | null;
  setAt: string;
}

export interface FeishuDocRegistration {
  docToken: string;
  nodeToken: string | null;
  /** The real space id Feishu reported at creation. */
  spaceId: string;
  /** `my_library` when created in the creator's own library. */
  createdIn: 'my_library' | null;
  parentNodeToken: string | null;
  projectKey: string | null;
  reqId: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface FeishuLinkStore {
  listFeishuWriteAllow(): Promise<FeishuWriteAllowEntry[]>;
  addFeishuWriteAllow(entry: FeishuWriteAllowEntry): Promise<void>;
  /** True when an entry was removed. */
  removeFeishuWriteAllow(spaceId: string, parentNodeToken: string | null): Promise<boolean>;
  getFeishuProjectTarget(projectKey: string): Promise<FeishuProjectTarget | null>;
  putFeishuProjectTarget(target: FeishuProjectTarget): Promise<void>;
  getFeishuDocRegistration(docToken: string): Promise<FeishuDocRegistration | null>;
  putFeishuDocRegistration(registration: FeishuDocRegistration): Promise<void>;
  getFeishuDocState(docToken: string): Promise<FeishuDocState | null>;
  putFeishuDocState(state: FeishuDocState): Promise<void>;
  /** QR rows with a live user authorization whose refresh token expires before `before` (keep-alive). */
  listFeishuUserAuthDue(before: Date): Promise<string[]>;
  createFeishuLinkState(row: FeishuLinkStateRow): Promise<void>;
  /** Single use: the row is gone after this call whatever the caller decides. */
  consumeFeishuLinkState(stateHash: string): Promise<FeishuLinkStateRow | null>;
  purgeFeishuLinkStates(expiredBefore: Date): Promise<number>;
  countFeishuLinkStates(userId: string): Promise<number>;
  getFeishuLink(userId: string): Promise<FeishuLinkRow | null>;
  /**
   * Insert or replace `userId`'s link, status `linked`. Refused, atomically,
   * when the same `openId` belongs to another user.
   */
  putFeishuLink(input: PutFeishuLinkInput, now: Date): Promise<PutFeishuLinkOutcome>;
  /**
   * `qr_app` rows: store a fresh user authorization. Refused atomically when
   * `unionId` belongs to another user's row; CAS on `revision`.
   */
  putFeishuUserAuthorization(userId: string, expectedRevision: number, input: FeishuUserAuthInput, now: Date): Promise<PutFeishuUserAuthOutcome>;
  /** `qr_app` rows: the user authorization needs a new scan; CAS on `revision`. */
  markFeishuUserAuthNeedsReauth(userId: string, expectedRevision: number, reason: FeishuUserAuthReason, now: Date): Promise<FeishuLinkRow | null>;
  /** CAS on `revision`; null when the row changed or vanished meanwhile. Clears `userAuthReason`. */
  updateFeishuLinkTokens(userId: string, expectedRevision: number, patch: FeishuTokenPatch, now: Date): Promise<FeishuLinkRow | null>;
  /** CAS on `revision`; null when the row changed or vanished meanwhile. */
  markFeishuLinkNeedsReauth(userId: string, expectedRevision: number, reason: FeishuReauthReason, now: Date): Promise<FeishuLinkRow | null>;
  deleteFeishuLink(userId: string): Promise<FeishuLinkRow | null>;
}

/** Hub stores that carry Feishu links expose them as `feishuLinks`. */
export function feishuLinksOf(store: unknown): FeishuLinkStore | null {
  const candidate = (store as { feishuLinks?: FeishuLinkStore } | null)?.feishuLinks;
  return candidate && typeof candidate.getFeishuLink === 'function' ? candidate : null;
}

/** In-memory implementation shared by `MemoryHubStore` (composition keeps that class's surface flat). */
export class MemoryFeishuLinkStore implements FeishuLinkStore {
  private readonly links = new Map<string, FeishuLinkRow>();
  private readonly states = new Map<string, FeishuLinkStateRow>();
  private readonly docStates = new Map<string, FeishuDocState>();
  private readonly allow = new Map<string, FeishuWriteAllowEntry>();
  private readonly targets = new Map<string, FeishuProjectTarget>();
  private readonly registry = new Map<string, FeishuDocRegistration>();

  async listFeishuWriteAllow(): Promise<FeishuWriteAllowEntry[]> {
    return [...this.allow.values()].map((e) => ({ ...e }));
  }

  async addFeishuWriteAllow(entry: FeishuWriteAllowEntry): Promise<void> {
    const key = `${entry.spaceId}\0${entry.parentNodeToken ?? ''}`;
    if (!this.allow.has(key)) this.allow.set(key, { ...entry });
  }

  async removeFeishuWriteAllow(spaceId: string, parentNodeToken: string | null): Promise<boolean> {
    return this.allow.delete(`${spaceId}\0${parentNodeToken ?? ''}`);
  }

  async getFeishuProjectTarget(projectKey: string): Promise<FeishuProjectTarget | null> {
    const t = this.targets.get(projectKey);
    return t ? { ...t } : null;
  }

  async putFeishuProjectTarget(target: FeishuProjectTarget): Promise<void> {
    this.targets.set(target.projectKey, { ...target });
  }

  async getFeishuDocRegistration(docToken: string): Promise<FeishuDocRegistration | null> {
    const r = this.registry.get(docToken);
    return r ? { ...r } : null;
  }

  async putFeishuDocRegistration(registration: FeishuDocRegistration): Promise<void> {
    if (!this.registry.has(registration.docToken)) this.registry.set(registration.docToken, { ...registration });
  }

  async getFeishuDocState(docToken: string): Promise<FeishuDocState | null> {
    const state = this.docStates.get(docToken);
    return state ? JSON.parse(JSON.stringify(state)) as FeishuDocState : null;
  }

  async putFeishuDocState(state: FeishuDocState): Promise<void> {
    this.docStates.set(state.docToken, JSON.parse(JSON.stringify(state)) as FeishuDocState);
  }

  async listFeishuUserAuthDue(before: Date): Promise<string[]> {
    return [...this.links.values()]
      .filter((r) => r.method === 'qr_app' && r.refreshTokenEnc && !r.userAuthReason && r.refreshExpiresAt !== null && r.refreshExpiresAt < before.toISOString())
      .map((r) => r.userId);
  }

  async createFeishuLinkState(row: FeishuLinkStateRow): Promise<void> {
    if (this.states.has(row.stateHash)) throw new Error('feishu link state collision');
    this.states.set(row.stateHash, { ...row, verifierEnc: Buffer.from(row.verifierEnc) });
  }

  async consumeFeishuLinkState(stateHash: string): Promise<FeishuLinkStateRow | null> {
    const row = this.states.get(stateHash) ?? null;
    this.states.delete(stateHash);
    return row ? { ...row } : null;
  }

  async purgeFeishuLinkStates(expiredBefore: Date): Promise<number> {
    let n = 0;
    for (const [key, row] of this.states) {
      if (row.expiresAt < expiredBefore.toISOString()) {
        this.states.delete(key);
        n += 1;
      }
    }
    return n;
  }

  async countFeishuLinkStates(userId: string): Promise<number> {
    return [...this.states.values()].filter((row) => row.userId === userId).length;
  }

  async getFeishuLink(userId: string): Promise<FeishuLinkRow | null> {
    const row = this.links.get(userId);
    return row ? cloneLink(row) : null;
  }

  async putFeishuLink(input: PutFeishuLinkInput, now: Date): Promise<PutFeishuLinkOutcome> {
    for (const row of this.links.values()) {
      if (row.userId !== input.userId && row.openId === input.openId) {
        return { kind: 'linked_elsewhere', otherUserId: row.userId };
      }
    }
    const previous = this.links.get(input.userId) ?? null;
    const at = now.toISOString();
    const row: FeishuLinkRow = {
      ...input,
      status: 'linked',
      reauthReason: null,
      revision: (previous?.revision ?? 0) + 1,
      linkedAt: previous && previous.openId === input.openId ? previous.linkedAt : at,
      updatedAt: at,
      userAuthReason: null,
      userAuthorizedAt: input.accessTokenEnc ? at : null,
    };
    this.links.set(input.userId, row);
    return { kind: 'ok', row: cloneLink(row), previous: previous ? cloneLink(previous) : null };
  }

  async putFeishuUserAuthorization(userId: string, expectedRevision: number, input: FeishuUserAuthInput, now: Date): Promise<PutFeishuUserAuthOutcome> {
    const row = this.links.get(userId);
    if (!row || row.revision !== expectedRevision || row.method !== 'qr_app') return { kind: 'conflict' };
    if (!input.unionId) return { kind: 'no_union_id' };
    for (const other of this.links.values()) {
      if (other.userId !== userId && other.unionId === input.unionId) return { kind: 'linked_elsewhere', otherUserId: other.userId };
    }
    const at = now.toISOString();
    const next: FeishuLinkRow = {
      ...row,
      ...input,
      unionId: input.unionId ?? row.unionId,
      tenantKey: input.tenantKey ?? row.tenantKey,
      name: input.name ?? row.name,
      avatarUrl: input.avatarUrl ?? row.avatarUrl,
      userAuthReason: null,
      userAuthorizedAt: at,
      revision: row.revision + 1,
      updatedAt: at,
    };
    this.links.set(userId, next);
    return { kind: 'ok', row: cloneLink(next), previous: cloneLink(row) };
  }

  async markFeishuUserAuthNeedsReauth(userId: string, expectedRevision: number, reason: FeishuUserAuthReason, now: Date): Promise<FeishuLinkRow | null> {
    const row = this.links.get(userId);
    if (!row || row.revision !== expectedRevision) return null;
    const next: FeishuLinkRow = { ...row, userAuthReason: reason, revision: row.revision + 1, updatedAt: now.toISOString() };
    this.links.set(userId, next);
    return cloneLink(next);
  }

  async updateFeishuLinkTokens(userId: string, expectedRevision: number, patch: FeishuTokenPatch, now: Date): Promise<FeishuLinkRow | null> {
    const row = this.links.get(userId);
    if (!row || row.revision !== expectedRevision) return null;
    const { appSecretEnc, ...rest } = patch;
    const next: FeishuLinkRow = {
      ...row,
      ...rest,
      appSecretEnc: appSecretEnc ?? row.appSecretEnc,
      // A qr_app row's app link status is not touched by a user-token refresh.
      ...(row.method === 'oauth' ? { status: 'linked' as const, reauthReason: null } : {}),
      userAuthReason: null,
      revision: row.revision + 1,
      updatedAt: now.toISOString(),
    };
    this.links.set(userId, next);
    return cloneLink(next);
  }

  async markFeishuLinkNeedsReauth(userId: string, expectedRevision: number, reason: FeishuReauthReason, now: Date): Promise<FeishuLinkRow | null> {
    const row = this.links.get(userId);
    if (!row || row.revision !== expectedRevision) return null;
    const next: FeishuLinkRow = { ...row, status: 'needs_reauth', reauthReason: reason, revision: row.revision + 1, updatedAt: now.toISOString() };
    this.links.set(userId, next);
    return cloneLink(next);
  }

  async deleteFeishuLink(userId: string): Promise<FeishuLinkRow | null> {
    const row = this.links.get(userId) ?? null;
    this.links.delete(userId);
    return row ? cloneLink(row) : null;
  }
}

function cloneLink(row: FeishuLinkRow): FeishuLinkRow {
  return {
    ...row,
    appSecretEnc: row.appSecretEnc ? Buffer.from(row.appSecretEnc) : null,
    accessTokenEnc: row.accessTokenEnc ? Buffer.from(row.accessTokenEnc) : null,
    refreshTokenEnc: row.refreshTokenEnc ? Buffer.from(row.refreshTokenEnc) : null,
  };
}
