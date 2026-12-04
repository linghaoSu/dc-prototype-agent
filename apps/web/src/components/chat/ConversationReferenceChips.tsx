/**
 * 引用到我的对话:被引用进这个输入框的对话(或其中一条消息),一枚一枚的小卡 ——
 * 「引用 @<name> 的对话 · <标题>」。发送时作为 `conversationReferences` 一起走,
 * daemon 检查读权限后把内容交给 agent。这里只画,外加一个移除键。
 */
import type { ReactElement } from 'react';
import { useT } from '../../i18n';
import type { PendingConversationReference } from '../../runtime/chat/conversation-ownership';
import { Icon } from '../Icon';
import styles from './ConversationReferenceChips.module.css';

export function ConversationReferenceChips({
  references,
  onRemove,
}: {
  references: ReadonlyArray<PendingConversationReference>;
  onRemove?: (reference: PendingConversationReference) => void;
}): ReactElement {
  const t = useT();
  return (
    <div className={styles.chips} data-testid="conversation-reference-chips">
      {references.map((reference) => {
        const title = reference.title?.trim() || t('chat.untitledConversation');
        const label = reference.ownerName
          ? t(reference.messageId ? 'chat.conversationReference.messageOf' : 'chat.conversationReference.conversationOf', { name: reference.ownerName, title })
          : t(reference.messageId ? 'chat.conversationReference.message' : 'chat.conversationReference.conversation', { title });
        return (
          <span
            key={`${reference.conversationId}:${reference.messageId ?? ''}`}
            className={styles.chip}
            data-testid="conversation-reference-chip"
          >
            <Icon name="comment" size={12} />
            <span className={styles.label}>{label}</span>
            {onRemove ? (
              <button
                type="button"
                className={styles.remove}
                aria-label={t('chat.conversationReference.remove')}
                title={t('chat.conversationReference.remove')}
                data-testid="conversation-reference-remove"
                onClick={() => onRemove(reference)}
              >
                <Icon name="close" size={10} />
              </button>
            ) : null}
          </span>
        );
      })}
    </div>
  );
}
