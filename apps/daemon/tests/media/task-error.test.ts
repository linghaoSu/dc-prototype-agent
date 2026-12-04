// F13a §8.1 D9 — `mediaTaskErrorFromFailure` classifies a credential seam
// failure by its own code + secret name, and the persisted record carries
// names only (`details.name`, `details.providerId`).

import { describe, expect, it } from 'vitest';

import { mediaTaskErrorFromFailure } from '../../src/media/task-error.js';
import { RunCredentialError } from '../../src/services/run-credentials-error.js';

describe('mediaTaskErrorFromFailure — RunCredentialError (F13a D9)', () => {
  it('SECRET_MISSING MEDIA_API_KEY:openai → 424, details.name/providerId, nextStep add-account-key', () => {
    const err = new RunCredentialError('SECRET_MISSING', 'no hub secret is set for MEDIA_API_KEY:openai', ['MEDIA_API_KEY:openai']);
    expect(mediaTaskErrorFromFailure(err, { model: 'gpt-image-2' })).toEqual({
      message: 'no hub secret is set for MEDIA_API_KEY:openai',
      status: 424,
      code: 'SECRET_MISSING',
      retryable: false,
      details: { name: 'MEDIA_API_KEY:openai', providerId: 'openai' },
      nextStep: 'add-account-key',
    });
  });

  it('HUB_UNAVAILABLE → 503, retryable, retry-later', () => {
    const err = new RunCredentialError('HUB_UNAVAILABLE', 'hub unavailable while reading user settings', ['MEDIA_API_KEY:openai']);
    expect(mediaTaskErrorFromFailure(err)).toMatchObject({ status: 503, code: 'HUB_UNAVAILABLE', retryable: true, nextStep: 'retry-later' });
  });

  it('MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER → 403, switch-model', () => {
    const err = new RunCredentialError('MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER', 'provider is host-bound', ['MEDIA_API_KEY:example']);
    expect(mediaTaskErrorFromFailure(err, { model: 'example/image' })).toMatchObject({
      status: 403,
      code: 'MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER',
      nextStep: 'switch-model',
      details: { name: 'MEDIA_API_KEY:example', providerId: 'example' },
    });
  });

  it('RUN_ACTOR_REQUIRED / RUNTIME_KEY_REJECTED → 403, sign-in', () => {
    expect(mediaTaskErrorFromFailure(new RunCredentialError('RUN_ACTOR_REQUIRED', 'x', ['MEDIA_API_KEY:openai']))).toMatchObject({ status: 403, nextStep: 'sign-in' });
    expect(mediaTaskErrorFromFailure(new RunCredentialError('RUNTIME_KEY_REJECTED', 'x', ['MEDIA_API_KEY:openai']))).toMatchObject({ status: 403, nextStep: 'sign-in' });
  });

  it('an agent-secret SECRET_MISSING keeps open-settings-style classification, never add-account-key', () => {
    const err = new RunCredentialError('SECRET_MISSING', 'no hub secret is set for ANTHROPIC_API_KEY', ['ANTHROPIC_API_KEY']);
    const record = mediaTaskErrorFromFailure(err);
    expect(record.nextStep).not.toBe('add-account-key');
    expect(record.details).toEqual({ name: 'ANTHROPIC_API_KEY' });
  });
});
