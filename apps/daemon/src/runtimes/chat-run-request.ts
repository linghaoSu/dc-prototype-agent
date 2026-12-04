// The per-turn user request as the agent receives it (#24b step 5.0, moved out
// of `server.ts` unchanged): the form-answer transition and the answered-form
// system overrides, the resume-continuation context, the todo recall keyhole and
// `composeChatUserRequestForAgent`, which puts them together with the message /
// transcript. Pure text; no daemon state.

import {
  ATTACHMENT_ONLY_REQUEST_LINE,
  isAttachmentOnlyRequest,
  renderUnfinishedTodoRecall,
  withAttachmentOnlyUserTurn,
  type RecalledTodo,
} from '@open-design/contracts';

export function telemetryPromptFromRunRequest(message: unknown, currentPrompt: unknown): unknown {
  return typeof currentPrompt === 'string' ? currentPrompt : message;
}

// Keep this header grammar aligned with parseFormAnswers in @open-design/contracts.
export const FORM_ANSWERS_HEADER_RE =
  /^\s*\[form answers(?:\s*[\u2014\-:]\s*([^\]\r\n]+))?\]\s*(?:\r?\n|$)/i;

// Aggressive OVERRIDE for weak / medium-strength plain agents (e.g.
// GPT-OSS-120B Medium, Gemini 3.5 Flash) that otherwise echo RULE 1's
// fenced form example back after the user has answered it. Strong models
// (Claude Sonnet 4.6, Gemini 3.1 Pro) already handle a shorter OVERRIDE;
// enumerating the anti-patterns is a no-op for them and a strong suppressor
// for the weaker ones. RULE 1 stays conditional: a genuinely new material
// blocker may still require a new, targeted form on any turn.
//
// Exported so tests pin both the trigger condition and the literal
// anti-patterns we ask the model to skip \u2014 silently weakening the
// list (e.g. dropping the markdown-fence ban) would reintroduce the
// form-echo regression on GPT-OSS / Gemini Flash.
export const FORM_ANSWERED_SYSTEM_OVERRIDE = `## OVERRIDE \u2014 submitted form answers are authoritative

The user already submitted their form answers (see # User request below).
Apply those answers. RULE 1 does not require another form merely because its
example appears in the system prompt.

Forbidden output for this turn:
- Re-emitting the answered \`discovery\` or \`task-type\` form, or asking again
  for information the submitted answers already provide.
- A markdown \`\`\`json fenced block echoing an answered form's schema or example.
- Form-asking prose that repeats the answered questions, such as
  "Got it \u2014 tell me the following" or
  "\u8bf7\u544a\u8bc9\u6211\u4ee5\u4e0b\u4fe1\u606f".
- Narrating fake system events such as "subagents stopped" or
  "server restart".

Required output for this turn:
- Open with a brief prose confirmation of what the brief is.
- Then apply RULE 2 as relevant and proceed to RULE 3 or the matching active
  workflow.
- Only if a new, materially blocking requirement remains unresolved may you
  emit one new targeted \`<question-form>\`; never repeat answered fields.

`;

// Smaller override for non-discovery / non-task-type form ids. These
// forms are not artifact-build transitions, so we only need to suppress
// the form re-ask without directing the model toward RULE 2 / RULE 3.
// Exported so tests can pin the literal content independently.
export const FORM_ANSWERED_GENERIC_OVERRIDE = `## OVERRIDE \u2014 submitted form answers are authoritative

The user already submitted their form answers (see # User request below).
Do not ask the same form again. Treat the submitted answers as the active
user instruction and respond accordingly. Ask again only if a new, materially
blocking requirement remains unresolved.

`;

export function formAnswerTransitionForCurrentPrompt(currentPrompt: unknown): string | null {
  if (typeof currentPrompt !== 'string') return null;
  const trimmed = currentPrompt.trim();
  if (!trimmed) return null;
  const match = FORM_ANSWERS_HEADER_RE.exec(trimmed);
  if (!match) return null;
  const rawFormId = (match[1] || 'form').trim() || 'form';
  const formId = rawFormId.replace(/[^\w.-]/g, '') || 'form';
  const lines = [
    '## Latest user turn - form answers submitted',
    trimmed,
    '',
    // Keep the wording in lock-step with main — the stronger answered-form
    // dedupe now lives in the system-prompt
    // `FORM_ANSWERED_SYSTEM_OVERRIDE` block, which every plain /
    // stream-json adapter sees. Diverging the
    // user-request transition string here breaks `chat-route.test
    // marks submitted discovery form answers ...` which asserts on
    // the exact main wording.
    `The user has answered the ${formId} form. Do not re-emit the answered form or repeat fields it already answered.`,
  ];
  if (formId.toLowerCase() === 'discovery' || formId.toLowerCase() === 'task-type') {
    lines.push(
      'Apply the submitted answers and continue with RULE 2 / RULE 3 or the matching active workflow. Only if a new, materially blocking requirement remains unresolved may you emit one targeted form; never repeat answered fields.',
    );
  } else {
    lines.push(
      'Treat these form answers as the active user turn instead of replaying the transcript as a fresh request.',
    );
  }
  return lines.join('\n');
}

/**
 * Background block that tells a FRESH session which request it is continuing.
 *
 * Only ever rendered for a turn whose message is a continuation directive AND
 * whose stored session the daemon refused (see `resolveResumeContinuationSeed`).
 * Absent for every other turn, so no existing prompt moves by a byte — and so
 * no upstream cached prefix moves either.
 */
export function renderResumeContinuationContext(
  originalRequest: string | null | undefined,
): string | null {
  const request = typeof originalRequest === 'string' ? originalRequest.trim() : '';
  if (!request) return null;
  return [
    '## Continuing an interrupted turn',
    'The previous attempt could not be continued in its original agent session,'
      + ' so this is a fresh session with no memory of it. The request that turn'
      + ' was working on:',
    '',
    request,
    '',
    'Any files it already wrote are still in the project — inspect them before'
      + ' redoing work.',
  ].join('\n');
}

export function composeChatUserRequestForAgent(
  message: unknown,
  currentPrompt: unknown,
  options: {
    skipTranscript?: boolean;
    /**
     * The request a refused upstream session was working on, when this turn is
     * a continuation directive the daemon could not resume. Rides the per-turn
     * user body for the same reason the todo recall below does: a resumed
     * session throws the rendered transcript away, and the system prompt is the
     * cached stable prefix. Omitted/empty leaves the composed body unchanged.
     */
    resumeContinuationOriginalRequest?: string | null;
    /**
     * The task list an earlier turn of this conversation last declared — the
     * WHOLE snapshot, finished rows included (see
     * `latestTodoWriteInputForConversation` + `recalledTodosFromTodoWriteInput`).
     * `renderUnfinishedTodoRecall` owns the question of whether any of it is
     * still open, and renders nothing when none of it is.
     *
     * This is the ONLY keyhole that reaches both branches below. A resumed
     * session throws the rendered transcript away entirely (`skipTranscript`),
     * so anything appended to the transcript is invisible to the 6 runtimes
     * with native resume; anything put in the system prompt moves the cached
     * stable prefix on every turn. The per-turn user body is the one place a
     * per-turn fact can ride for free, and `formAnswerTransitionForCurrentPrompt`
     * below is the existing precedent for synthesizing into it.
     *
     * Empty/omitted MUST leave the composed body byte-identical to before.
     */
    previousTurnTaskList?: readonly RecalledTodo[];
    /**
     * #29: what the turn attached. When the turn has no words but does have
     * attachments, the user body carries `ATTACHMENT_ONLY_REQUEST_LINE`
     * instead of the empty-turn placeholder (resume path) / an empty last
     * `## user` section (create path). Omitted, or a turn with words, leaves
     * the composed body byte-identical to before.
     */
    attachments?: { imageCount: number; attachmentCount: number; commentCount?: number };
  } = {},
) {
  // When the adapter resumes its own session, the
  // daemon-rendered `## user` / `## assistant` transcript is a duplicate
  // of what the upstream CLI already has in memory — and the embedded
  // copy carries the literal `<question-form>` markup the agent emitted
  // on turn 1, which the model then re-emits on turn 2. Send only the
  // latest user turn (`currentPrompt`) in that case; the external runtime's
  // native session memory provides the rest.
  const skip = options.skipTranscript === true;
  // Native-session clients normally provide `currentPrompt`, but headless
  // callers such as `od run start --message` only populate `message`. On a
  // resumed session that value is the latest turn, not a rendered transcript,
  // so dropping it would send the misleading empty-turn placeholder instead.
  const bodySource = skip
    ? (typeof currentPrompt === 'string' ? currentPrompt : message)
    : message;
  const attachments = options.attachments;
  const body =
    typeof bodySource === 'string' && bodySource.trim()
      ? (skip || !attachments ? bodySource : withAttachmentOnlyUserTurn(bodySource, attachments))
      : attachments && isAttachmentOnlyRequest({ ...attachments, text: bodySource })
        ? ATTACHMENT_ONLY_REQUEST_LINE
        : '(No extra typed instruction.)';
  const transition = formAnswerTransitionForCurrentPrompt(currentPrompt);
  // Stated before the turn's own words, the same way the form-answer transition
  // is: it is background the agent reads first, not something the user said.
  const recall = renderUnfinishedTodoRecall(options.previousTurnTaskList);
  // Stated before everything else: a fresh session must learn what it is
  // continuing before it reads the directive telling it to continue.
  const continuationContext = renderResumeContinuationContext(
    options.resumeContinuationOriginalRequest,
  );
  const parts: string[] = [];
  if (continuationContext) parts.push(continuationContext);
  if (recall) parts.push(recall);
  if (!transition) {
    parts.push(body);
  } else if (skip) {
    // The transition block already embeds the trimmed `currentPrompt`
    // (the submitted form answers). On the resume path `body` IS
    // `currentPrompt`, so appending it would ship the answers twice
    // (issue #6239); the transition alone carries the whole turn.
    parts.push(transition);
  } else {
    parts.push(transition, '## Full conversation transcript', body);
  }
  // With no recall block this is byte-for-byte the pre-feature result in all
  // three branches — a conversation with nothing outstanding cannot shift a
  // single prompt byte (and so cannot move an upstream cache boundary).
  return parts.join('\n\n');
}
