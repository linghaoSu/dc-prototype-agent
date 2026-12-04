/**
 * 队友的对话(多人团队项目):队友可以看,只有对话的主人能改。
 * 一行安静的说明 —— 「这是 <name> 的对话 · 只读」—— 加两颗动作:「引用到我的对话」
 * (把这段对话作为引用带进我自己的对话的输入框)与「在我的对话中继续」
 * (把这段对话分叉成**我自己的**对话,daemon 的 fork,新对话归我)。
 * 规则的权威在 daemon(`apps/daemon/src/collab/conversation-ownership.ts`),这里只画。
 */
import type { ReactElement } from 'react';
import { Button } from '@open-design/components';
import { useT } from '../../i18n';
import { Icon } from '../Icon';
import styles from './ConversationOwnerNotice.module.css';

export function ConversationOwnerNotice({
  ownerName,
  onContinue,
  onQuote,
  continuing = false,
}: {
  ownerName: string;
  onContinue?: () => void;
  /** 引用到我的对话:把这段对话作为引用带进我自己的对话。 */
  onQuote?: () => void;
  continuing?: boolean;
}): ReactElement {
  const t = useT();
  return (
    <div className={styles.notice} data-testid="conversation-owner-notice" role="status">
      <Icon name="info" />
      <span className={styles.text}>{t('chat.conversationOwner.readOnlyNotice', { name: ownerName })}</span>
      {onQuote ? (
        <Button
          size="sm"
          variant="ghost"
          data-testid="conversation-owner-quote"
          onClick={onQuote}
        >
          {t('chat.conversationOwner.quoteToMine')}
        </Button>
      ) : null}
      {onContinue ? (
        <Button
          size="sm"
          variant="secondary"
          data-testid="conversation-owner-continue"
          disabled={continuing}
          onClick={onContinue}
        >
          {continuing ? t('chat.conversationOwner.continuing') : t('chat.conversationOwner.continueInMine')}
        </Button>
      ) : null}
    </div>
  );
}
