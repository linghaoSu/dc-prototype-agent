import type { HubClient } from '../auth/hub-client.js';
import type { UserPrincipal } from '../auth/principal.js';
import type { FeishuIntakeBinding } from '../db.js';

type DraftInput = { id: string; text: string; sentAt: number };

interface FeishuBotIntakeDeps {
  hub: Pick<HubClient, 'feishu'>;
  listBindings: () => FeishuIntakeBinding[];
  listPrincipals: () => Iterable<UserPrincipal>;
  isLive: (principal: UserPrincipal) => boolean;
  saveDraft: (principal: UserPrincipal, binding: FeishuIntakeBinding, entry: DraftInput) => Promise<boolean>;
  onError: (phase: 'poll' | 'save' | 'ack') => void;
}

function pendingEntries(body: unknown): DraftInput[] {
  if (!body || typeof body !== 'object' || !('entries' in body) || !Array.isArray(body.entries)) return [];
  return body.entries.filter((entry): entry is DraftInput =>
    Boolean(entry) && typeof entry === 'object'
    && typeof entry.id === 'string' && /^[0-9a-f]{64}$/u.test(entry.id)
    && typeof entry.text === 'string' && entry.text.trim().length > 0
    && typeof entry.sentAt === 'number' && Number.isSafeInteger(entry.sentAt)
  );
}

/** Poll using each sender's own control key. Keep the Hub receipt pending until the draft is durable. */
export async function runFeishuBotIntakeSweep(deps: FeishuBotIntakeDeps, stopping = () => false): Promise<void> {
  const fetchIntake = deps.hub.feishu?.bind(deps.hub);
  if (!fetchIntake || stopping()) return;
  const bindings = deps.listBindings();
  if (bindings.length === 0) return;
  for (const principal of deps.listPrincipals()) {
    for (const binding of bindings) {
      if (stopping()) return;
      if (!deps.isLive(principal)) break;
      const path = `/intake?chat_id=${encodeURIComponent(binding.chatId)}&sent_after=${binding.boundAt}` as const;
      const pending = await fetchIntake(principal.controlKey, { method: 'GET', path });
      // Optional feature: an older Hub or a Hub without the deployment app has no receiver.
      if (pending.status === 404) return;
      if (pending.status === 401 || pending.status === 403) break;
      if (pending.status !== 200 || !('body' in pending)) {
        deps.onError('poll');
        break;
      }
      for (const entry of pendingEntries(pending.body)) {
        if (stopping()) return;
        if (!deps.isLive(principal)) break;
        if (entry.sentAt < binding.boundAt) continue;
        let saved: boolean;
        try {
          saved = await deps.saveDraft(principal, binding, entry);
        } catch {
          deps.onError('save');
          continue;
        }
        if (!saved || !deps.isLive(principal)) continue;
        const ack = await fetchIntake(principal.controlKey, { method: 'POST', path: `/intake/${entry.id}/ack` });
        if (ack.status === 401 || ack.status === 403) break;
        if (ack.status !== 200) deps.onError('ack');
      }
    }
  }
}

export function startFeishuBotIntake(deps: FeishuBotIntakeDeps): () => Promise<void> {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = runFeishuBotIntakeSweep(deps, () => stopped)
        .catch(() => deps.onError('poll'))
        .finally(schedule);
    }, 30_000);
    timer.unref();
  };
  schedule();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await inFlight;
  };
}
