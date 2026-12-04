/**
 * 宿主说明行(#29):用户开着 Design Harness,这一轮却走了普通流程,而且这一轮
 * **没有执行记录**可以把说明挂进去(8 家 agent 不吐工具事件,`chat/AGENTS.md` §3)。
 *
 * 形态照 `PauseLine`:一行灰字、句首一枚 info 图标、没有卡、没有按钮。文案按家族取
 * (与执行记录里的 `NoteRow` 同一组 i18n 键),守护进程的原始原因码只挂在 `title` 上。
 * 有执行记录时**不画这一行**,同一句话是记录里的第一行 —— 两边只出现一边,
 * 由 `runtime/chat/build-turn-blocks.ts` 决定,这里只画。
 */
import type { ReactElement } from 'react';
import { useT } from '../../i18n';
import type { ShellNote } from '../../runtime/chat/contract';
import { Icon } from '../Icon';
import styles from './HostNoteLine.module.css';

export function HostNoteLine({ note }: { note: ShellNote }): ReactElement {
  const t = useT();
  const text = t(`chat.record.harnessFallback.${note.family}`, { harness: t('labs.harnessName') });
  return (
    <div className={styles.line} data-testid="chat-host-note-line" data-note={note.note} data-note-family={note.family} title={note.reason}>
      <Icon name="info" />
      <span>{text}</span>
    </div>
  );
}
