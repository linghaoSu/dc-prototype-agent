import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { FeishuIntakeEventsConfig } from './config.js';
import { FEISHU_INTAKE_RETENTION_MS, type FeishuIntakeMessage } from './feishu-intake-store.js';

type JsonObject = Record<string, unknown>;
type Callback = { challenge: string } | { event: JsonObject };
const REQUEST_SKEW_MS = 5 * 60_000;
export const FEISHU_INTAKE_CHAT_ID = /^oc_[A-Za-z0-9_-]{1,128}$/u;
const OPEN_ID = /^ou_[A-Za-z0-9_-]{1,128}$/u;
const MESSAGE_ID = /^om_[A-Za-z0-9_-]{1,128}$/u;
const TENANT_KEY = /^[A-Za-z0-9_-]{1,128}$/u;

export class FeishuEventVerificationError extends Error {
  constructor() { super('feishu_event_invalid'); }
}

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseObject(raw: Buffer | string): JsonObject | undefined {
  try {
    return object(JSON.parse(raw.toString()));
  } catch {
    return undefined;
  }
}

function matchesSecret(candidate: unknown, expected: string): boolean {
  const presented = Buffer.from(string(candidate));
  const configured = Buffer.from(expected);
  return presented.length === configured.length && timingSafeEqual(presented, configured);
}

function signatureMatches(raw: Buffer, headers: IncomingHttpHeaders, key: string, now: Date): boolean {
  const timestamp = string(headers['x-lark-request-timestamp']);
  const nonce = string(headers['x-lark-request-nonce']);
  const signature = string(headers['x-lark-signature']);
  if (!/^\d{10}$/u.test(timestamp) || !/^[\x21-\x7e]{1,128}$/u.test(nonce) || !/^[0-9a-f]{64}$/iu.test(signature)) return false;
  if (Math.abs(now.getTime() - Number(timestamp) * 1000) > REQUEST_SKEW_MS) return false;
  // The signature covers the exact HTTP body bytes, including whitespace.
  const expected = createHash('sha256').update(timestamp).update(nonce).update(key).update(raw).digest();
  return timingSafeEqual(Buffer.from(signature, 'hex'), expected);
}

function decrypt(encrypted: string, key: string): JsonObject | undefined {
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(encrypted)) return undefined;
  const blob = Buffer.from(encrypted, 'base64');
  if (blob.length < 32 || blob.length % 16 !== 0) return undefined;
  try {
    const decipher = createDecipheriv('aes-256-cbc', createHash('sha256').update(key).digest(), blob.subarray(0, 16));
    return parseObject(Buffer.concat([decipher.update(blob.subarray(16)), decipher.final()]));
  } catch {
    return undefined;
  }
}

export function verifyFeishuCallback(
  raw: Buffer, headers: IncomingHttpHeaders, config: FeishuIntakeEventsConfig, appId: string, now: Date,
): Callback {
  const verifiedSignature = signatureMatches(raw, headers, config.encryptKey, now);
  if (headers['x-lark-signature'] !== undefined && !verifiedSignature) throw new FeishuEventVerificationError();
  const body = parseObject(raw);
  const encrypted = string(body?.encrypt);
  const payload = encrypted ? decrypt(encrypted, config.encryptKey) : body;
  const challenge = payload?.type === 'url_verification' ? string(payload.challenge) : '';
  // The URL validation request may arrive without signature headers. Its
  // verification token only authorizes echoing a challenge, never an event.
  if (challenge && challenge.length <= 512 && matchesSecret(payload?.token, config.verificationToken)) return { challenge };

  const header = object(payload?.header);
  if (!encrypted || !payload || payload.schema !== '2.0' || header?.app_id !== appId
    || !matchesSecret(header.token, config.verificationToken)
    || !verifiedSignature) {
    throw new FeishuEventVerificationError();
  }
  return { event: payload };
}

/** A verified sender in a group conversation must explicitly mention this bot. */
export async function readFeishuGroupIntake(
  payload: JsonObject, now: Date, botOpenId: () => Promise<string>,
): Promise<FeishuIntakeMessage | null> {
  const header = object(payload.header);
  if (header?.event_type !== 'im.message.receive_v1') return null;
  const event = object(payload.event);
  const sender = object(event?.sender);
  const message = object(event?.message);
  if (sender?.sender_type !== 'user' || message?.chat_type !== 'group' || message.message_type !== 'text') return null;
  const appId = string(header.app_id);
  const tenantKey = string(header.tenant_key);
  const senderOpenId = string(object(sender.sender_id)?.open_id);
  const chatId = string(message.chat_id);
  const messageId = string(message.message_id);
  const createdAt = Number(string(message.create_time));
  if (!TENANT_KEY.test(tenantKey) || !OPEN_ID.test(senderOpenId)
    || !FEISHU_INTAKE_CHAT_ID.test(chatId) || !MESSAGE_ID.test(messageId)
    || !Number.isSafeInteger(createdAt) || createdAt < now.getTime() - FEISHU_INTAKE_RETENTION_MS
    || createdAt > now.getTime() + REQUEST_SKEW_MS) return null;
  if (sender.tenant_key !== undefined && sender.tenant_key !== tenantKey) return null;

  const text = string(parseObject(string(message.content))?.text);
  if (!text || !Array.isArray(message.mentions) || message.mentions.length === 0) return null;
  const bot = await botOpenId();
  const botMentions = new Set(message.mentions.flatMap((value: unknown) => {
    const mention = object(value);
    const key = string(mention?.key);
    return object(mention?.id)?.open_id === bot && /^@_user_\d+$/u.test(key) ? [key] : [];
  }));
  if (botMentions.size === 0) return null;
  const draftText = text.replace(/@_user_\d+/gu, (key) => botMentions.has(key) ? '' : key).trim();
  return draftText ? { appId, tenantKey, senderOpenId, chatId, messageId, text: draftText, createdAt } : null;
}
