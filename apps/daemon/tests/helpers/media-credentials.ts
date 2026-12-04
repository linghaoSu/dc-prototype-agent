// F13a test seam: the local media cascade as a `MediaCredentialResolver`, so
// the mechanical `actor / credentialContext / mediaCredentials` args a
// `generateMedia` / `searchResearch` / `listElevenLabsVoiceOptions` call now
// requires can be threaded in one line without touching behaviour.

import { readMaskedConfig, readProviderCredentialUnscoped } from '../../src/media/config.js';
import {
  createLocalMediaCredentialResolver,
  type MediaCredentialContext,
  type MediaCredentialResolver,
} from '../../src/services/media-credentials.js';

export const LOCAL_MEDIA_CONTEXT: MediaCredentialContext = { purpose: 'media', caller: 'media:generate' };

export function localMediaCredentials(projectRoot: string): MediaCredentialResolver {
  return createLocalMediaCredentialResolver({ projectRoot, readUnscoped: readProviderCredentialUnscoped, readMasked: readMaskedConfig });
}

/** The three args every media call site gained in F13a, for a single-user, not-logged-in daemon. */
export function localMediaArgs(projectRoot: string): {
  actor: null;
  credentialContext: MediaCredentialContext;
  mediaCredentials: MediaCredentialResolver;
} {
  return { actor: null, credentialContext: LOCAL_MEDIA_CONTEXT, mediaCredentials: localMediaCredentials(projectRoot) };
}
