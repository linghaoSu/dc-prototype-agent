// D3 — pure commit-message format/parse round trip, title rules, type/scope
// inference, trailer order, body cap, and no-secrets.

import { describe, expect, it } from 'vitest';

import {
  COMMIT_BODY_MAX_BYTES,
  PROJECT_VERSION_KINDS,
  firstSentence,
  formatCommitMessage,
  inferScope,
  inferType,
  parseCommitMessage,
  runTitleFromPrompt,
  stripPromptMarkup,
  truncateTitle,
  type CommitMessageInput,
} from '../../src/services/project-history/message.js';

const base: CommitMessageInput = {
  type: 'feat',
  scope: 'pricing',
  title: 'Add pricing page',
  body: 'Add a pricing page with three tiers.\n\nKeep the hero.',
  changed: [
    { status: 'A', path: 'pages/pricing.html' },
    { status: 'M', path: 'index.html' },
    { status: 'D', path: 'old-hero.svg' },
    { status: 'R', from: 'a.css', path: 'b.css' },
  ],
  kind: 'run',
  runId: 'run_123',
  conversationId: 'conv_1',
  messageId: 'msg_1',
  agentId: 'claude',
  model: 'claude-sonnet-4',
  actor: 'user_42',
  designSystem: { id: 'acme', version: '1.4.0', digest: 'sha256:abc' },
  taskId: 'task_1',
  parentRunId: 'run_0',
  contended: true,
  skipped: [{ path: 'huge.mp4', reason: 'too-large' }, { path: 'vendor/x', reason: 'nested-repo' }],
};

describe('project history commit message (D3)', () => {
  it('round-trips every kind', () => {
    for (const kind of PROJECT_VERSION_KINDS) {
      const input: CommitMessageInput = { ...base, kind, restoreOf: kind === 'revert' ? 'a'.repeat(40) : null, restorePath: kind === 'revert' ? 'index.html' : null };
      const text = formatCommitMessage(input);
      const parsed = parseCommitMessage(text);
      expect(parsed.kind).toBe(kind);
      expect(parsed.type).toBe('feat');
      expect(parsed.scope).toBe('pricing');
      expect(parsed.title).toBe('Add pricing page');
      expect(parsed.body).toBe(base.body);
      expect(parsed.changed).toEqual(base.changed);
      expect(parsed.runId).toBe('run_123');
      expect(parsed.conversationId).toBe('conv_1');
      expect(parsed.messageId).toBe('msg_1');
      expect(parsed.agentId).toBe('claude');
      expect(parsed.model).toBe('claude-sonnet-4');
      expect(parsed.actor).toBe('user_42');
      expect(parsed.designSystem).toEqual({ id: 'acme', version: '1.4.0' });
      expect(parsed.taskId).toBe('task_1');
      expect(parsed.parentRunId).toBe('run_0');
      expect(parsed.contended).toBe(true);
      expect(parsed.skipped).toEqual(base.skipped);
      if (kind === 'revert') {
        expect(parsed.restoreOf).toBe('a'.repeat(40));
        expect(parsed.restorePath).toBe('index.html');
      }
    }
  });

  it('emits trailers in canonical order as the last paragraph', () => {
    const text = formatCommitMessage(base);
    const trailerBlock = text.trimEnd().split('\n\n').pop()!.split('\n');
    const keys = trailerBlock.map((l) => l.split(':')[0]);
    expect(keys).toEqual([
      'OD-Kind', 'OD-Run-Id', 'OD-Conversation-Id', 'OD-Message-Id', 'OD-Agent', 'OD-Model', 'OD-Actor',
      'OD-Design-System', 'OD-Task-Id', 'OD-Parent-Run', 'OD-Contended', 'OD-Skipped', 'OD-Skipped',
    ]);
    expect(text.startsWith('feat(pricing): Add pricing page\n\n')).toBe(true);
    expect(text).toContain('Changed files:\n- A pages/pricing.html\n- M index.html\n- D old-hero.svg\n- R a.css → b.css');
  });

  it('cuts titles at word boundaries within 72 columns and handles CJK', () => {
    const long = 'Please build a very long and detailed landing page for the new product launch with pricing, testimonials, and an FAQ section';
    const t = firstSentence(long);
    expect(Array.from(t).length).toBeLessThanOrEqual(72);
    expect(t.endsWith('…')).toBe(true);
    expect(t.slice(0, -1).endsWith(' ')).toBe(false);
    const cjk = '请为新产品做一个非常详细的落地页，包含定价、评价和常见问题。然后再加一个页脚。';
    expect(firstSentence(cjk)).toBe('请为新产品做一个非常详细的落地页，包含定价、评价和常见问题');
    expect(truncateTitle('短标题')).toBe('短标题');
    const subject = formatCommitMessage({ ...base, scope: null, title: long }).split('\n')[0]!;
    expect(subject.length).toBeLessThanOrEqual(80);
  });

  it('strips markdown and question-form blocks and falls back when empty', () => {
    const prompt = '# Heading\n\n**Make** a `pricing` page.\n<question-form id="x">\n  <q>a?</q>\n</question-form>\n\n- more';
    expect(stripPromptMarkup(prompt)).toBe('Heading Make a pricing page. more');
    expect(runTitleFromPrompt(prompt, {})).toBe('Heading Make a pricing page');
    expect(runTitleFromPrompt('<question-form></question-form>', { page: 'index' })).toBe('Update index');
    expect(runTitleFromPrompt(null, { agentId: 'codex' })).toBe('run codex');
  });

  it('infers type and scope from the change set', () => {
    expect(inferType([{ status: 'A', path: 'a.html' }])).toBe('feat');
    expect(inferType([{ status: 'M', path: 'a.css' }, { status: 'M', path: 'b.png' }])).toBe('refactor');
    expect(inferType([{ status: 'M', path: 'a.html' }])).toBe('chore');
    expect(inferType([{ status: 'M', path: 'a.html' }], { repair: true })).toBe('fix');
    expect(inferScope([{ status: 'M', path: 'pages/checkout.html' }])).toBe('checkout');
    expect(inferScope([{ status: 'M', path: 'a.html' }, { status: 'A', path: 'b.htm' }])).toBe('pages');
    expect(inferScope([{ status: 'M', path: 'a.css' }])).toBeNull();
  });

  it('caps the body at 64 KiB and keeps trailers parseable', () => {
    const body = 'x'.repeat(COMMIT_BODY_MAX_BYTES + 5000);
    const text = formatCommitMessage({ ...base, body });
    const parsed = parseCommitMessage(text);
    expect(Buffer.byteLength(parsed.body ?? '')).toBeLessThanOrEqual(COMMIT_BODY_MAX_BYTES + 32);
    expect(parsed.body?.endsWith('…[truncated]')).toBe(true);
    expect(parsed.runId).toBe('run_123');
  });

  it('never carries secrets or the data root', () => {
    const text = formatCommitMessage({ ...base, body: 'Use ANTHROPIC_API_KEY=sk-ant-please\n\nRUNTIME dir /data/od' });
    // The body is verbatim by design; the *structured* fields never carry them.
    const parsed = parseCommitMessage(text);
    for (const value of Object.values(parsed.trailers).flat()) {
      expect(value).not.toMatch(/odr_|runtimeKey|sk-ant-/u);
    }
    expect(text).not.toContain('runtimeKey');
  });

  // F14g R-09 (message part): `kind:'resolve'`, multi-valued `OD-Resolve-Pick`
  // (a path containing `=` round-trips through lastIndexOf), `OD-Resolve-Pending`;
  // `:runId` is emitted for `combined` only.
  it('R-09: resolve kind + multi-valued OD-Resolve-Pick + OD-Resolve-Pending round-trip; runId only on combined', () => {
    const text = formatCommitMessage({
      type: 'chore', scope: 'pages', title: 'combine with team version', kind: 'resolve', actor: 'user-u', work: 'main',
      mergeBase: 'a'.repeat(40), resolveSession: '11111111-2222-4333-8444-555555555555',
      resolvePicks: [{ path: 'index.html', pick: 'combined', runId: 'run_9' }, { path: 'a=b/tokens.css', pick: 'mine', runId: 'ignored' }, { path: 'old.svg', pick: 'theirs' }, { path: 'p.html', pick: 'pending', runId: 'ignored' }],
      resolvePending: 1, parentRunId: 'run_9',
    });
    const lines = text.split('\n');
    expect(lines.filter((l) => l.startsWith('OD-Resolve-Pick: '))).toEqual(['OD-Resolve-Pick: index.html=combined:run_9', 'OD-Resolve-Pick: a=b/tokens.css=mine', 'OD-Resolve-Pick: old.svg=theirs', 'OD-Resolve-Pick: p.html=pending']);
    expect(text).toContain('OD-Kind: resolve\n');
    expect(text).toContain('OD-Resolve-Pending: 1\n');
    expect(text).not.toMatch(/OD-Resolve-Pick: .*;/u); // never the single-line `;`-joined form
    const parsed = parseCommitMessage(text);
    expect(parsed.kind).toBe('resolve');
    expect(parsed.resolveSession).toBe('11111111-2222-4333-8444-555555555555');
    expect(parsed.resolvePicks).toEqual([{ path: 'index.html', pick: 'combined', runId: 'run_9' }, { path: 'a=b/tokens.css', pick: 'mine' }, { path: 'old.svg', pick: 'theirs' }, { path: 'p.html', pick: 'pending' }]);
    expect(parsed.resolvePending).toBe(1);
    expect(parsed.parentRunId).toBe('run_9');
    expect(parsed.mergeBase).toBe('a'.repeat(40));
  });

  it('F14h: carries OD-DS-Version / OD-DS-Upgrade trailers in order and parses them back', () => {
    const version = formatCommitMessage({ type: 'chore', title: 'version 1.5.0', kind: 'ds-version', actor: 'u1', work: 'main', dsVersion: '1.5.0' });
    expect(version).toContain('OD-Kind: ds-version\n');
    expect(version.indexOf('OD-Work: main')).toBeLessThan(version.indexOf('OD-DS-Version: 1.5.0'));
    const parsedVersion = parseCommitMessage(version);
    expect(parsedVersion.kind).toBe('ds-version');
    expect(parsedVersion.dsVersion).toBe('1.5.0');
    expect(parsedVersion.dsUpgrade).toBeNull();
    const upgrade = formatCommitMessage({ type: 'chore', title: 'Acme DS 1.5.0', kind: 'ds-upgrade', actor: 'u1', dsUpgrade: { id: 'acme-ds', from: '1.4.0', to: '1.5.0' } });
    const parsedUpgrade = parseCommitMessage(upgrade);
    expect(parsedUpgrade.kind).toBe('ds-upgrade');
    expect(parsedUpgrade.dsUpgrade).toEqual({ id: 'acme-ds', from: '1.4.0', to: '1.5.0' });
    expect(parsedUpgrade.dsVersion).toBeNull();
  });
});
