import { describe, expect, it } from 'vitest';

import {
  API_ERROR_CODES,
  MEDIA_FAILURE_NEXT_STEPS,
  mediaFailureNextStep,
  type MediaCredentialOrigin,
  type MediaProviderConfigResponse,
  type ProjectMediaTask,
} from '../src/index';

/**
 * F13a §8.2 — the contract surface of the media credential path: one new API
 * error code, one new next step keyed on the `SECRET_MISSING:MEDIA_API_KEY:<id>`
 * grammar, and the names-only DTOs the web consumes.
 */
describe('F13a media credential contracts', () => {
  it('publishes MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER', () => {
    expect(API_ERROR_CODES).toContain('MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER');
  });

  it("adds 'add-account-key' to the closed next-step vocabulary", () => {
    expect(MEDIA_FAILURE_NEXT_STEPS).toContain('add-account-key');
  });

  it('a missing MEDIA_API_KEY:<id> hub secret points at Account & keys', () => {
    expect(mediaFailureNextStep({ code: 'SECRET_MISSING', details: { name: 'MEDIA_API_KEY:openai' } })).toBe('add-account-key');
  });

  it('a missing agent secret keeps its existing classification', () => {
    expect(mediaFailureNextStep({ code: 'SECRET_MISSING', details: { name: 'ANTHROPIC_API_KEY' } })).not.toBe('add-account-key');
    expect(mediaFailureNextStep({ code: 'SECRET_MISSING' })).not.toBe('add-account-key');
  });

  it('maps the hub credential codes onto the ladder', () => {
    expect(mediaFailureNextStep({ code: 'RUN_ACTOR_REQUIRED' })).toBe('sign-in');
    expect(mediaFailureNextStep({ code: 'RUNTIME_KEY_REQUIRED' })).toBe('sign-in');
    expect(mediaFailureNextStep({ code: 'RUNTIME_KEY_REJECTED' })).toBe('sign-in');
    expect(mediaFailureNextStep({ code: 'HUB_UNAVAILABLE' })).toBe('retry-later');
    expect(mediaFailureNextStep({ code: 'MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER' })).toBe('switch-model');
  });

  it('types the names-only DTOs', () => {
    const origin: MediaCredentialOrigin = 'hub';
    const task: ProjectMediaTask = {
      taskId: 't', status: 'done', startedAt: 0, endedAt: 1, elapsed: 1, progress: [], progressCount: 0,
      credentialOrigin: origin, actorUserId: 'user-a',
    };
    const config: MediaProviderConfigResponse = {
      policy: 'strict',
      hubReachable: true,
      providers: { openai: { configured: true, source: 'hub', apiKeyTail: '', baseUrl: '' } },
      aliases: { effective: {}, env: {}, stored: {} },
    };
    expect(task.credentialOrigin).toBe('hub');
    expect(config.providers.openai!.source).toBe('hub');
  });
});
