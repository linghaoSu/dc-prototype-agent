import { describe, expect, it, vi } from 'vitest';
import type { HubEventsSubscriber } from '../../src/collab/hub-events-subscriber.js';
import { createWorkspaceHubSubscriptionManager } from '../../src/collab/workspace-hub-subscriptions.js';

describe('WorkspaceHubSubscriptionManager', () => {
  it('keeps one upstream carrier for local event streams', () => {
    const stop = vi.fn();
    const manager = createWorkspaceHubSubscriptionManager({
      start: (): HubEventsSubscriber => ({
        connected: () => true,
        refreshEndpoint: vi.fn(),
        stop,
      }),
    });

    const releaseFirst = manager.retainEventInterest('workspace-a');
    const releaseSecond = manager.retainEventInterest('workspace-a');
    expect(manager.activeWorkspaceIds()).toEqual(['workspace-a']);

    releaseFirst();
    releaseFirst();
    expect(stop).not.toHaveBeenCalled();
    releaseSecond();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(manager.activeWorkspaceIds()).toEqual([]);
  });

  it('re-resolves every active stream when the account credential changes', () => {
    const refreshEndpoint = vi.fn();
    const manager = createWorkspaceHubSubscriptionManager({
      start: () => ({
        stop: vi.fn(),
        connected: () => true,
        refreshEndpoint,
      }),
    });
    manager.retainEventInterest('workspace-a');
    manager.retainEventInterest('workspace-b');

    manager.refreshEndpoints();

    expect(refreshEndpoint).toHaveBeenCalledTimes(2);
  });

  it('dedupes local event interests into one upstream per workspace', () => {
    const started: string[] = [];
    const stopped: string[] = [];
    const manager = createWorkspaceHubSubscriptionManager({
      start: (workspaceId): HubEventsSubscriber => {
        started.push(workspaceId);
        return {
          connected: () => true,
          refreshEndpoint: vi.fn(),
          stop: () => stopped.push(workspaceId),
        };
      },
    });

    const releaseA = manager.retainEventInterest('workspace-a');
    const releaseB1 = manager.retainEventInterest('workspace-b');
    const releaseB2 = manager.retainEventInterest('workspace-b');
    expect(started).toEqual(['workspace-a', 'workspace-b']);
    expect(manager.activeWorkspaceIds()).toEqual(['workspace-a', 'workspace-b']);

    releaseA();
    expect(stopped).toEqual(['workspace-a']);
    expect(manager.activeWorkspaceIds()).toEqual(['workspace-b']);

    releaseB1();
    expect(stopped).toEqual(['workspace-a']);
    releaseB2();
    expect(stopped).toEqual(['workspace-a', 'workspace-b']);

    manager.dispose();
    expect(stopped).toEqual(['workspace-a', 'workspace-b']);
  });

  it('stops a workspace immediately after its final reason is revoked', () => {
    const stop = vi.fn();
    const manager = createWorkspaceHubSubscriptionManager({
      start: (): HubEventsSubscriber => ({
        connected: () => false,
        refreshEndpoint: vi.fn(),
        stop,
      }),
    });
    const release = manager.retainEventInterest('workspace-a');
    release();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(manager.activeWorkspaceIds()).toEqual([]);
    manager.dispose();
  });

  it('caps live upstream SSE connections without consulting ambient selection', () => {
    const started: string[] = [];
    const stopped: string[] = [];
    const manager = createWorkspaceHubSubscriptionManager({
      maxSubscribers: 2,
      start: (workspaceId): HubEventsSubscriber => {
        started.push(workspaceId);
        return {
          connected: () => true,
          refreshEndpoint: vi.fn(),
          stop: () => stopped.push(workspaceId),
        };
      },
    });

    manager.retainEventInterest('workspace-a');
    manager.retainEventInterest('workspace-b');
    manager.retainEventInterest('workspace-c');
    expect(manager.activeWorkspaceIds()).toEqual(['workspace-a', 'workspace-b']);
    expect(started).toEqual(['workspace-a', 'workspace-b']);
    expect(stopped).toEqual([]);
    manager.dispose();
  });
});
