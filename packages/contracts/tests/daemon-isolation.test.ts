// F13c follow-up — `/api/daemon/isolation/*` DTOs and error codes.
import { describe, expect, it } from 'vitest';

import {
  API_ERROR_CODES,
  DAEMON_ISOLATION_SUBJECTS_PATH,
  daemonIsolationSubjectActionPath,
  type DaemonIsolationSubject,
  type DaemonIsolationSubjectsResponse,
} from '../src/index.js';

describe('daemon isolation contracts (F13c §6)', () => {
  it('exposes the route paths', () => {
    expect(DAEMON_ISOLATION_SUBJECTS_PATH).toBe('/api/daemon/isolation/subjects');
    expect(daemonIsolationSubjectActionPath('u_a', 'stop')).toBe('/api/daemon/isolation/subjects/u_a/stop');
    expect(daemonIsolationSubjectActionPath('a b', 'purge')).toBe('/api/daemon/isolation/subjects/a%20b/purge');
  });

  it('exposes the live-run refusal code', () => {
    expect(API_ERROR_CODES).toContain('ISOLATION_SUBJECT_BUSY');
  });

  it('types the subjects response', () => {
    const subject: DaemonIsolationSubject = {
      subjectId: 'od-user-u_a',
      hubUserId: 'u_a',
      projectId: null,
      state: 'running',
      liveRuns: 0,
      lastActivityAt: 1,
    };
    const body: DaemonIsolationSubjectsResponse = {
      kind: 'kubernetes',
      admin: false,
      image: { ref: 'od-agent:1', digest: 'sha256:abc' },
      subjects: [subject],
    };
    expect(body.subjects[0]!.hubUserId).toBe('u_a');
  });
});
