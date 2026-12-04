/**
 * The user turn when a message carries attachments and no text (#29).
 *
 * One source for every prompt path. The OD Next Bundle refuses an empty
 * `user_first_prompt` slot (`od-next-prompt-bundle-v2.ts`, the no-empty-slot
 * rule), so a screenshot sent without words used to throw at freeze time and
 * the daemon silently fell back to the ordinary flow. The classic and BYOK
 * paths accepted the empty text and left the model with only `@image`
 * references to guess from. All three now put this one neutral line where the
 * user's words would go. It states a fact and gives no task of its own, so it
 * cannot compete with a task profile or a Skill: what to do with the files is
 * still the recipe's and the model's call.
 */
export const ATTACHMENT_ONLY_REQUEST_LINE =
  'The user sent attachments without a message. Treat the attached files as the request: inspect them and respond to what they show.';

export interface AttachmentOnlyRequestInput {
  /** The user's text as resolved for this turn (`currentPrompt` or `message`). */
  text: unknown;
  imageCount: number;
  /** Project / uploaded attachments, images included or not — any count > 0 qualifies. */
  attachmentCount: number;
  commentCount?: number;
}

/** True when the turn has no words but does have something attached. */
export function isAttachmentOnlyRequest(input: AttachmentOnlyRequestInput): boolean {
  const text = typeof input.text === 'string' ? input.text : '';
  if (text.trim().length > 0) return false;
  return input.imageCount > 0 || input.attachmentCount > 0 || (input.commentCount ?? 0) > 0;
}

/**
 * The text to compose as the user turn: the user's own words when there are
 * any, the fixed line for an attachment-only turn, and `''` unchanged when the
 * turn is genuinely empty (that remains the caller's validation to make).
 */
export function attachmentOnlyRequestText(input: AttachmentOnlyRequestInput): string {
  const text = typeof input.text === 'string' ? input.text : '';
  if (text.trim().length > 0) return text;
  return isAttachmentOnlyRequest(input) ? ATTACHMENT_ONLY_REQUEST_LINE : text;
}

const USER_SECTION_HEAD = '## user\n';

/**
 * The body of the LAST `## user` section of a daemon-rendered transcript
 * (`buildDaemonTranscript`: `## <role>\n<body>` sections joined by blank
 * lines), or `null` when the transcript does not end in a user turn. A
 * pure-attachment message renders as `## user\n` — a present, empty turn.
 */
export function lastUserTurnBody(transcript: unknown): string | null {
  if (typeof transcript !== 'string') return null;
  const sections = transcript.split(/\n\n(?=## )/u);
  const last = sections[sections.length - 1] ?? '';
  return last.startsWith(USER_SECTION_HEAD) ? last.slice(USER_SECTION_HEAD.length) : null;
}

/**
 * The classic/BYOK create path sends the WHOLE transcript as the user body, so
 * the attachment-only line belongs inside the last `## user` section, where
 * the turn's own words would be — not appended after the transcript. Returns
 * the transcript unchanged when its last user turn already has words.
 */
export function withAttachmentOnlyUserTurn(transcript: string, attachments: Omit<AttachmentOnlyRequestInput, 'text'>): string {
  const body = lastUserTurnBody(transcript);
  if (body === null || !isAttachmentOnlyRequest({ ...attachments, text: body })) return transcript;
  return `${transcript.slice(0, transcript.length - body.length)}${ATTACHMENT_ONLY_REQUEST_LINE}`;
}

/**
 * Why a run the user asked to take the Design Harness (OD Next) path ran the
 * ordinary flow instead, grouped into the few families the product can
 * explain. `null` for a reason that is not a fallback (the user turned the
 * harness off, or the request kind never takes it).
 */
export type OdNextFallbackFamily = 'agent' | 'capability' | 'rollout' | 'preparation' | 'other';

export const OD_NEXT_FALLBACK_DIAGNOSTIC = 'od_next_fallback';

export function odNextFallbackFamily(reasonCode: string): OdNextFallbackFamily | null {
  switch (reasonCode) {
    case 'od_next_rollout_eligible':
    case 'od_next_rollout_off':
    case 'od_next_rollout_content_disabled':
    case 'od_next_rollout_behavior_disabled':
    case 'od_next_rollout_explicit_user_authority':
    case 'od_next_rollout_not_applicable':
      return null;
    case 'od_next_rollout_agent_ineligible':
    case 'od_next_rollout_bundled_identity_required':
    case 'od_next_rollout_task_bucket_ineligible':
      return 'agent';
    case 'od_next_rollout_x1_capability_fixture_unverified':
    case 'od_next_rollout_x2_active_unapproved':
      return 'capability';
    case 'od_next_rollout_assignment_excluded':
      return 'rollout';
    case 'od_next_rollout_prestart_preparation_failed':
      return 'preparation';
    default:
      if (reasonCode.startsWith('od_next_rollout_capability_')) return 'capability';
      return 'other';
  }
}
