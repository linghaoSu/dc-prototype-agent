import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  clearRecentApiFailures,
  readRecentApiFailures,
  recordApiFailure,
} from '../src/http/api-failure-journal.js';
import { sendApiError } from '../src/http/api-errors.js';

function responseForRoute(routePath: unknown, originalUrl: string, baseUrl = ''): Response {
  const request = {
    method: 'GET',
    originalUrl,
    url: originalUrl,
    baseUrl,
    route: routePath === undefined ? undefined : { path: routePath },
  } as Request;
  const response = {
    req: request,
    status: () => response,
    json: () => response,
  } as unknown as Response;
  return response;
}

describe('API failure diagnostics journal', () => {
  beforeEach(() => {
    clearRecentApiFailures();
  });

  it.each([
    {
      label: 'short plugin id',
      routePath: '/api/plugins/:id',
      originalUrl: '/api/plugins/private-crm',
      expected: '/api/plugins/:id',
      privateValue: 'private-crm',
    },
    {
      label: 'filename',
      routePath: '/api/projects/:id/files/:fileName',
      originalUrl: '/api/projects/client-alpha/files/customer-notes.md',
      expected: '/api/projects/:id/files/:fileName',
      privateValue: 'customer-notes.md',
    },
    {
      label: 'short asset slug',
      routePath: '/api/plugins/assets/:slug',
      originalUrl: '/api/plugins/assets/acme',
      expected: '/api/plugins/assets/:slug',
      privateValue: 'acme',
    },
    {
      label: 'mounted router resource id',
      routePath: '/resources/:resourceId',
      originalUrl: '/api/workspaces/customer-success/resources/q3-plan',
      baseUrl: '/api/workspaces/customer-success',
      expected: '/api/:mounted/resources/:resourceId',
      privateValue: 'customer-success',
    },
  ])('records the declared route template instead of a user-controlled $label', ({
    routePath,
    originalUrl,
    baseUrl,
    expected,
    privateValue,
  }) => {
    sendApiError(
      responseForRoute(routePath, originalUrl, baseUrl),
      404,
      'NOT_FOUND',
      'not found',
    );

    expect(readRecentApiFailures()).toHaveLength(1);
    expect(readRecentApiFailures()[0]?.path).toBe(expected);
    expect(JSON.stringify(readRecentApiFailures())).not.toContain(privateValue);
  });

  it('uses a fixed marker when no Express route metadata is available', () => {
    sendApiError(
      responseForRoute(undefined, '/api/plugins/private-crm'),
      404,
      'NOT_FOUND',
      'not found',
    );

    expect(readRecentApiFailures()[0]?.path).toBe('/api/:unmatched');
    expect(JSON.stringify(readRecentApiFailures())).not.toContain('private-crm');
  });
});
