import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';

/** The provider retries deliveries. Keep their receipts through the retry window. */
export const FEISHU_INTAKE_RETENTION_MS = 24 * 60 * 60_000;

export interface FeishuIntakeMessage {
  appId: string;
  tenantKey: string;
  senderOpenId: string;
  chatId: string;
  messageId: string;
  text: string;
  createdAt: number;
}

export interface FeishuIntakeEntry {
  id: string;
  messageId: string;
  text: string;
  sentAt: number;
  receivedAt: string;
}

export interface FeishuIntakeStore {
  accept(message: FeishuIntakeMessage, now: Date): void;
  pending(userId: string, appId: string, chatId: string, now: Date, sentAfter?: number): FeishuIntakeEntry[];
  acknowledge(userId: string, appId: string, id: string, now: Date): void;
  prune(now: Date): void;
}

// Match the original OAuth link even after an account is unlinked or reassigned.
// Token rotation does not change the link's linked_at value.
const activeSender = `
  l.user_id = e.user_id AND l.method = 'oauth' AND l.status = 'linked'
  AND l.app_id = e.app_id AND l.tenant_key = e.tenant_key
  AND l.open_id = e.open_id AND l.linked_at = e.linked_at
`;

export class SqliteFeishuIntakeStore implements FeishuIntakeStore {
  constructor(private readonly db: Database.Database) {}

  accept(message: FeishuIntakeMessage, now: Date): void {
    const id = createHash('sha256')
      .update(JSON.stringify([message.appId, message.tenantKey, message.messageId])).digest('hex');
    // Resolve the identity and record the receipt in one statement. Another
    // caller cannot replace the link between identity lookup and the insert.
    this.db.prepare(`
      INSERT INTO feishu_intake_events
        (id, user_id, app_id, tenant_key, open_id, linked_at, chat_id, message_id, message_text, sent_at, received_at)
      SELECT @id, user_id, app_id, tenant_key, open_id, linked_at, @chatId, @messageId, @text, @createdAt, @receivedAt
      FROM feishu_links
      WHERE method = 'oauth' AND status = 'linked' AND app_id = @appId
        AND tenant_key = @tenantKey AND open_id = @senderOpenId AND linked_at <= @messageCreatedAt
      ON CONFLICT (id) DO NOTHING
    `).run({ ...message, id, receivedAt: now.getTime(), messageCreatedAt: new Date(message.createdAt).toISOString() });
  }

  pending(userId: string, appId: string, chatId: string, now: Date, sentAfter = 0): FeishuIntakeEntry[] {
    const rows = this.db.prepare(`
      SELECT e.id, e.message_id, e.message_text, e.sent_at, e.received_at
      FROM feishu_intake_events e JOIN feishu_links l ON ${activeSender}
      WHERE e.user_id = ? AND e.app_id = ? AND e.chat_id = ?
        AND e.acknowledged_at IS NULL AND e.received_at >= ? AND e.sent_at >= ?
      ORDER BY e.received_at, e.id LIMIT 50
    `).all(userId, appId, chatId, now.getTime() - FEISHU_INTAKE_RETENTION_MS, sentAfter) as Array<{
      id: string;
      message_id: string;
      message_text: string;
      sent_at: number;
      received_at: number;
    }>;
    return rows.map((row) => ({
      id: row.id, messageId: row.message_id, text: row.message_text, sentAt: row.sent_at,
      receivedAt: new Date(row.received_at).toISOString(),
    }));
  }

  acknowledge(userId: string, appId: string, id: string, now: Date): void {
    this.db.prepare(`
      UPDATE feishu_intake_events AS e SET acknowledged_at = ?, message_text = ''
      WHERE e.id = ? AND e.user_id = ? AND e.app_id = ? AND e.acknowledged_at IS NULL
        AND EXISTS (SELECT 1 FROM feishu_links l WHERE ${activeSender})
    `).run(now.getTime(), id, userId, appId);
  }

  prune(now: Date): void {
    this.db.prepare('DELETE FROM feishu_intake_events WHERE received_at < ?')
      .run(now.getTime() - FEISHU_INTAKE_RETENTION_MS);
  }
}
