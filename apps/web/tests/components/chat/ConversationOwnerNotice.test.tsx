// @vitest-environment jsdom
// The read-only notice shown above the composer in a teammate's conversation.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationOwnerNotice } from '../../../src/components/chat/ConversationOwnerNotice';
import { ConversationReferenceChips } from '../../../src/components/chat/ConversationReferenceChips';
import { I18nProvider } from '../../../src/i18n';

afterEach(cleanup);

describe('ConversationOwnerNotice', () => {
  it('names the owner and continues in my own conversation', () => {
    const onContinue = vi.fn();
    render(<I18nProvider initial="zh-CN"><ConversationOwnerNotice ownerName="麻薯" onContinue={onContinue} /></I18nProvider>);
    expect(screen.getByTestId('conversation-owner-notice').textContent).toContain('这是 麻薯 的对话 · 只读');
    fireEvent.click(screen.getByTestId('conversation-owner-continue'));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('without an action it only explains; while continuing the button waits', () => {
    const { rerender } = render(<I18nProvider initial="en"><ConversationOwnerNotice ownerName="Alice" /></I18nProvider>);
    expect(screen.getByTestId('conversation-owner-notice').textContent).toContain("This is Alice's conversation · read-only");
    expect(screen.queryByTestId('conversation-owner-continue')).toBeNull();
    rerender(<I18nProvider initial="en"><ConversationOwnerNotice ownerName="Alice" onContinue={() => {}} continuing /></I18nProvider>);
    expect((screen.getByTestId('conversation-owner-continue') as HTMLButtonElement).disabled).toBe(true);
  });

  it('引用到我的对话 is its own action next to the fork', () => {
    const onQuote = vi.fn();
    render(<I18nProvider initial="zh-CN"><ConversationOwnerNotice ownerName="麻薯" onQuote={onQuote} onContinue={() => {}} /></I18nProvider>);
    expect(screen.getByTestId('conversation-owner-quote').textContent).toBe('引用到我的对话');
    fireEvent.click(screen.getByTestId('conversation-owner-quote'));
    expect(onQuote).toHaveBeenCalledTimes(1);
  });
});

describe('ConversationReferenceChips', () => {
  it('names whose conversation is quoted and removes one', () => {
    const onRemove = vi.fn();
    const refs = [
      { conversationId: 'c1', messageId: null, title: '首页改版', ownerName: '麻薯' },
      { conversationId: 'c2', messageId: 'm1', title: null, ownerName: null },
    ];
    render(<I18nProvider initial="zh-CN"><ConversationReferenceChips references={refs} onRemove={onRemove} /></I18nProvider>);
    const chips = screen.getAllByTestId('conversation-reference-chip').map((chip) => chip.textContent);
    expect(chips[0]).toBe('引用 @麻薯 的对话 · 首页改版');
    expect(chips[1]).toContain('引用消息 · ');
    fireEvent.click(screen.getAllByTestId('conversation-reference-remove')[1]!);
    expect(onRemove).toHaveBeenCalledWith(refs[1]);
  });
});
