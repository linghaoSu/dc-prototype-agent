/**
 * P3 — model-mapping window math (`PUT /api/providers/bindings/:id/model-mapping`).
 * Slots come from the contract (`PROVIDER_MODEL_SLOTS`); an empty slot means
 * "use the suggestion shown", so it is left out of the payload — except the
 * main slot, which falls back to its suggestion because the daemon requires it.
 */
import { PROVIDER_MODEL_SLOTS, type ProviderAgent } from '@open-design/contracts';

export type ModelSlotLabelKey =
  | 'credentials.mapping.slot.model'
  | 'credentials.mapping.slot.main'
  | 'credentials.mapping.slot.haiku'
  | 'credentials.mapping.slot.sonnet'
  | 'credentials.mapping.slot.opus';

const SLOT_LABELS: Record<string, ModelSlotLabelKey> = {
  model: 'credentials.mapping.slot.model',
  ANTHROPIC_MODEL: 'credentials.mapping.slot.main',
  ANTHROPIC_DEFAULT_HAIKU_MODEL: 'credentials.mapping.slot.haiku',
  ANTHROPIC_DEFAULT_SONNET_MODEL: 'credentials.mapping.slot.sonnet',
  ANTHROPIC_DEFAULT_OPUS_MODEL: 'credentials.mapping.slot.opus',
};

export function mappingSlots(runner: ProviderAgent): readonly string[] {
  return PROVIDER_MODEL_SLOTS[runner];
}

export function slotLabelKey(slot: string): ModelSlotLabelKey {
  return SLOT_LABELS[slot] ?? 'credentials.mapping.slot.model';
}

export function mainSlot(runner: ProviderAgent): string {
  return PROVIDER_MODEL_SLOTS[runner][0];
}

const MODEL_ID = /^[^\s"'\\]{1,128}$/u;

export interface MappingFormResult {
  mapping: Record<string, string> | null;
  /** Slots whose value is not a valid model id. */
  invalid: string[];
}

export function buildMappingPayload(
  runner: ProviderAgent,
  values: Record<string, string>,
  suggested: Record<string, string>,
): MappingFormResult {
  const mapping: Record<string, string> = {};
  const invalid: string[] = [];
  const main = mainSlot(runner);
  for (const slot of mappingSlots(runner)) {
    const raw = (values[slot] ?? '').trim();
    const value = raw || (slot === main ? (suggested[slot] ?? '').trim() : '');
    if (!value) {
      if (slot === main) invalid.push(slot);
      continue;
    }
    if (!MODEL_ID.test(value)) {
      invalid.push(slot);
      continue;
    }
    mapping[slot] = value;
  }
  return { mapping: invalid.length === 0 ? mapping : null, invalid };
}
