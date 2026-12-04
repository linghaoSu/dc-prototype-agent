import { describe, expect, it, vi } from 'vitest';

import { createGitLabApi } from '../../src/services/gitlab/gitlab-api.js';

const PROVIDER = 'https://gitlab.example.test';

function hangingResponse(prefix: string, onCancel: () => void): Response {
  const bytes = new TextEncoder().encode(prefix);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
    },
    cancel() {
      onCancel();
    },
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function chunkedResponse(chunks: Uint8Array[], onCancel: () => void): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
    },
    cancel() {
      onCancel();
    },
  }), { status: 200 });
}

describe('anonymous GitLab provider response bounds', () => {
  it('keeps the timeout active while a JSON body is consumed', async () => {
    let cancelled = false;
    const fetchImpl = vi.fn(async () => hangingResponse('{"id":42', () => { cancelled = true; }));
    const api = createGitLabApi({ gitlabUrl: () => PROVIDER, fetchImpl, timeoutMs: 20 });

    await expect(api.publicProject(42, PROVIDER)).rejects.toThrow(expect.objectContaining({
      code: 'GITLAB_UNAVAILABLE',
      status: 503,
    }));
    expect(cancelled).toBe(true);
  });

  it('keeps the timeout active while a raw-file body is consumed', async () => {
    let cancelled = false;
    const fetchImpl = vi.fn(async () => hangingResponse('partial', () => { cancelled = true; }));
    const api = createGitLabApi({ gitlabUrl: () => PROVIDER, fetchImpl, timeoutMs: 20 });

    await expect(api.publicRawFile(42, 'main', 'index.html', 1_024, PROVIDER)).rejects.toThrow(expect.objectContaining({
      code: 'GITLAB_UNAVAILABLE',
      status: 503,
    }));
    expect(cancelled).toBe(true);
  });

  it('stops buffering JSON as soon as the anonymous response exceeds 2 MiB', async () => {
    let cancelled = false;
    const fetchImpl = vi.fn(async () => chunkedResponse([
      new Uint8Array(1024 * 1024),
      new Uint8Array(1024 * 1024 + 1),
    ], () => { cancelled = true; }));
    const api = createGitLabApi({ gitlabUrl: () => PROVIDER, fetchImpl });

    await expect(api.publicProject(42, PROVIDER)).rejects.toThrow(expect.objectContaining({
      code: 'GITLAB_UNAVAILABLE',
      status: 503,
    }));
    expect(cancelled).toBe(true);
  });

  it('stops buffering a raw file at its caller-provided limit', async () => {
    let cancelled = false;
    const fetchImpl = vi.fn(async () => chunkedResponse([
      new Uint8Array(8),
      new Uint8Array(9),
    ], () => { cancelled = true; }));
    const api = createGitLabApi({ gitlabUrl: () => PROVIDER, fetchImpl });

    await expect(api.publicRawFile(42, 'main', 'index.html', 16, PROVIDER)).rejects.toThrow(expect.objectContaining({
      code: 'GITLAB_UNAVAILABLE',
      status: 413,
    }));
    expect(cancelled).toBe(true);
  });
});
