/**
 * F15b — pure sheet math for Account & keys → Logins Add.
 * No React, no fetch. The sheet component only draws this view.
 */
import {
  HUB_CREDENTIAL_FILE_TABLE,
  LOGIN_FILE_MAX_BYTES,
  loginFilePresent,
  lookupHubCredentialFile,
  type HubCredentialFileAgent,
  type HubCredentialFileMeta,
  type HubCredentialFileMethod,
} from '@open-design/contracts';

export type LoginPair = {
  agent: HubCredentialFileAgent;
  fileKey: string;
  method: HubCredentialFileMethod;
};

export type ClientRefuse = 'empty' | 'not_json' | 'too_large' | null;

export interface LoginFileSheetView {
  pair: LoginPair | null;
  mode: 'add' | 'replace';
  existingTail: string | null;
  parsed: unknown | null;
  refuse: ClientRefuse;
  presentWarn: boolean;
  canSave: boolean;
  byteLength: number;
}

/** First missing table pair. All present → codex/auth.json replace. */
export function defaultLoginPair(existing: ReadonlyArray<{ agent: string; fileKey: string }>): LoginPair {
  const have = new Set(existing.map((f) => `${f.agent}/${f.fileKey}`));
  const missing = HUB_CREDENTIAL_FILE_TABLE.find((r) => !have.has(`${r.agent}/${r.fileKey}`));
  return missing ?? HUB_CREDENTIAL_FILE_TABLE[0]!;
}

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function evaluateLoginFileSheet(
  agent: string,
  fileKey: string,
  value: string,
  files: ReadonlyArray<Pick<HubCredentialFileMeta, 'agent' | 'fileKey' | 'fingerprintTail'>>,
): LoginFileSheetView {
  const row = lookupHubCredentialFile(agent, fileKey);
  const pair: LoginPair | null = row ? { agent: row.agent, fileKey: row.fileKey, method: row.method } : null;
  const existing = files.find((f) => f.agent === agent && f.fileKey === fileKey) ?? null;
  const byteLength = utf8ByteLength(value);
  let parsed: unknown | null = null;
  let refuse: ClientRefuse = null;
  if (value.trim() === '') refuse = 'empty';
  else if (byteLength > LOGIN_FILE_MAX_BYTES) refuse = 'too_large';
  else {
    try {
      parsed = JSON.parse(value);
    } catch {
      refuse = 'not_json';
    }
  }
  const presentWarn = refuse === null && parsed !== null && !loginFilePresent(agent, fileKey, parsed);
  return {
    pair,
    mode: existing ? 'replace' : 'add',
    existingTail: existing?.fingerprintTail ?? null,
    parsed,
    refuse,
    presentWarn,
    canSave: refuse === null && pair !== null,
    byteLength,
  };
}
