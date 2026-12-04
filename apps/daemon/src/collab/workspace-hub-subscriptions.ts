import type { HubEventsSubscriber } from './hub-events-subscriber.js';

export interface WorkspaceHubSubscriptionManagerOptions {
  start(workspaceId: string): HubEventsSubscriber;
  /** Hard process cap; overflow workspaces recover through the poll floor. */
  maxSubscribers?: number;
}

/**
 * Owns the process-wide set of native Hub workspace event streams.
 *
 * Every live stream is backed by a connected Workspace EventSource. A
 * daemon-global UI selection is deliberately not a subscription authority.
 */
export class WorkspaceHubSubscriptionManager {
  private readonly eventWorkspaceReferences = new Map<string, number>();
  private readonly subscribers = new Map<string, HubEventsSubscriber>();
  private disposed = false;
  private environmentGeneration = 0;
  private readonly maxSubscribers: number;

  constructor(private readonly options: WorkspaceHubSubscriptionManagerOptions) {
    this.maxSubscribers = Math.max(1, options.maxSubscribers ?? 8);
  }

  activeWorkspaceIds(): string[] {
    return [...this.subscribers.keys()].sort();
  }

  /**
   * Keep an upstream carrier for a locally connected Workspace EventSource.
   * The returned release is idempotent because Express may emit both `finish`
   * and `close` for one response.
   */
  retainEventInterest(workspaceIdInput: string): () => void {
    this.assertUsable();
    const workspaceId = workspaceIdInput.trim();
    if (!workspaceId) return () => undefined;
    this.eventWorkspaceReferences.set(
      workspaceId,
      (this.eventWorkspaceReferences.get(workspaceId) ?? 0) + 1,
    );
    this.reconcile();
    const environmentGeneration = this.environmentGeneration;
    let released = false;
    return () => {
      if (
        released ||
        this.disposed ||
        environmentGeneration !== this.environmentGeneration
      ) {
        return;
      }
      released = true;
      const remaining = (this.eventWorkspaceReferences.get(workspaceId) ?? 1) - 1;
      if (remaining > 0) {
        this.eventWorkspaceReferences.set(workspaceId, remaining);
      } else {
        this.eventWorkspaceReferences.delete(workspaceId);
      }
      this.reconcile();
    };
  }

  /**
   * F10d contract for the identity-keyed follow-up: release every upstream
   * stream owned by one principal partition after it is evicted or revoked.
   * Streams are not yet identity-keyed (multi-user daemons open none), so this
   * is a no-op today; the registry already calls it on eviction.
   */
  dropIdentity(_identityKey: string): void {
    if (this.disposed) return;
  }

  /** Re-resolve every live stream after the signed-in credential changes. */
  refreshEndpoints(): void {
    this.assertUsable();
    for (const subscriber of this.subscribers.values()) {
      subscriber.refreshEndpoint();
    }
  }

  /**
   * Drop every scope retained under the previous daemon-global profile.
   * Workspace ids are environment-owned, so open
   * renderer EventSources may carry an id across a profile switch.
   */
  resetForEnvironmentChange(): void {
    this.assertUsable();
    this.environmentGeneration += 1;
    for (const subscriber of this.subscribers.values()) subscriber.stop();
    this.subscribers.clear();
    this.eventWorkspaceReferences.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const subscriber of this.subscribers.values()) subscriber.stop();
    this.subscribers.clear();
    this.eventWorkspaceReferences.clear();
  }

  private reconcile(): void {
    const ordered = [...this.eventWorkspaceReferences.keys()];
    const desired = new Set<string>();
    for (const workspaceId of ordered) {
      if (desired.size >= this.maxSubscribers) break;
      desired.add(workspaceId);
    }
    for (const [workspaceId, subscriber] of this.subscribers) {
      if (desired.has(workspaceId)) continue;
      subscriber.stop();
      this.subscribers.delete(workspaceId);
    }
    for (const workspaceId of desired) {
      if (this.subscribers.has(workspaceId)) continue;
      this.subscribers.set(workspaceId, this.options.start(workspaceId));
    }
  }

  private assertUsable(): void {
    if (this.disposed) {
      throw new Error('workspace hub subscription manager is disposed');
    }
  }
}

export function createWorkspaceHubSubscriptionManager(
  options: WorkspaceHubSubscriptionManagerOptions,
): WorkspaceHubSubscriptionManager {
  return new WorkspaceHubSubscriptionManager(options);
}
