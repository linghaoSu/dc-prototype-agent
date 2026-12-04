import { DESIGN_LOOM_PRODUCT } from '@open-design/contracts';
import type { Dict } from '../../i18n/types';
import { Icon } from '../Icon';
import type { SupportChannel } from './SupportDialog';

export function supportChannels(t: (key: keyof Dict) => string): SupportChannel[] {
  return [{
    id: 'project-support',
    name: t('chat.runError.contactSupportCta'),
    href: `${DESIGN_LOOM_PRODUCT.repositoryUrl}/issues`,
    icon: <Icon name="github" size={20} />,
  }];
}
