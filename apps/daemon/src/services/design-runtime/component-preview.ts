import { retireCapability } from '../capability-retirement.js';
import type { ComponentPreviewRequest, ComponentPreviewResponse, DesignSystemSourceFile } from '@open-design/contracts';

export interface ComponentPreviewAuthority {
  readSourceFile(path: string): Promise<DesignSystemSourceFile>;
  projectRoot?: string | undefined;
  assertCurrent(): Promise<void>;
  assertCurrentSync(): void;
}

/** Legacy React source preview is retired; the authority is never acquired. */
export function createComponentPreviewService(_deps: { acquireAuthority(projectId: string): Promise<ComponentPreviewAuthority> }) {
  return { async componentPreview(_projectId: string, _raw: ComponentPreviewRequest, _reauthorize: () => Promise<void> = async () => {}): Promise<ComponentPreviewResponse> {
    retireCapability('jsx_artifact');
  } };
}
