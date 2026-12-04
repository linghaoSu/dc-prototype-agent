/**
 * Request-scoped principal propagation (F10d §2.2).
 *
 * The principal middleware runs the rest of the request pipeline inside
 * `runWithPrincipal`, so code that has no `req` in hand (legacy no-arg
 * fetchers) can still find the principal whose work it
 * is doing. This is defence in depth: wherever a `req` is available callers
 * pass `requestPrincipal(req)` explicitly.
 *
 * A timer, poller, or SSE-driven refresh started outside any request has no
 * store and resolves to `LOCAL_IMPLICIT`, which the authority registry maps to
 * the signed-out singleton — never to a user's partition (I-H).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { LOCAL_IMPLICIT, type Principal } from './principal.js';

const store = new AsyncLocalStorage<Principal>();

export function runWithPrincipal<T>(principal: Principal, fn: () => T): T {
  return store.run(principal, fn);
}

export function currentPrincipal(): Principal {
  return store.getStore() ?? LOCAL_IMPLICIT;
}

export function hasRequestPrincipal(): boolean {
  return store.getStore() !== undefined;
}

/**
 * Run `fn` outside any request principal (`store.exit`). Pollers, retry
 * timers, and other background work started from inside a request must not
 * inherit — and freeze — that request's principal for the process lifetime
 * (F10d I-H); they run as `LOCAL_IMPLICIT`, i.e. the signed-out singleton.
 */
export function runWithoutPrincipal<T>(fn: () => T): T {
  return store.exit(fn);
}

/**
 * Express middleware that re-enters the request principal's ALS store.
 *
 * Multer (and any middleware that resumes the pipeline from a stream event
 * created outside the store) loses the AsyncLocalStorage context, so handlers
 * behind it would resolve to the signed-out singleton. Mount this immediately
 * after such middleware; it is a no-op when `req.principal` is absent.
 */
export function reenterRequestPrincipal(
  req: { principal?: Principal },
  _res: unknown,
  next: () => void,
): void {
  if (req.principal) {
    runWithPrincipal(req.principal, next);
    return;
  }
  next();
}
