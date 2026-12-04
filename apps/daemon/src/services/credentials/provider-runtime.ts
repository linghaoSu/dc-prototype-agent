/**
 * Provider-runtime fallbacks for the P1 seam.
 *
 * The daemon runs copilot / custom routes through P2's
 * `providerServices.runtime` (`services/providers/`). What stays here:
 * `ProviderRuntimeUnavailableError` (mapped to `PROVIDER_RUNTIME_UNAVAILABLE`
 * when a caller has no runtime), the throwing `unavailableProviderRuntime`
 * test fixture, and a small slot for tests that swap runtimes.
 */
import type { ProviderRuntime } from '@open-design/contracts';

export class ProviderRuntimeUnavailableError extends Error {
  readonly code = 'PROVIDER_RUNTIME_UNAVAILABLE';
  constructor(message = 'no provider runtime is installed on this daemon') {
    super(message);
    this.name = 'ProviderRuntimeUnavailableError';
  }
}

export const unavailableProviderRuntime: ProviderRuntime = {
  async prepare() {
    throw new ProviderRuntimeUnavailableError();
  },
  async verify() {
    throw new ProviderRuntimeUnavailableError();
  },
};

export interface ProviderRuntimeSlot {
  readonly current: ProviderRuntime;
  /** True once a real runtime replaced the placeholder. */
  readonly installed: boolean;
  install(runtime: ProviderRuntime): void;
}

export function createProviderRuntimeSlot(initial: ProviderRuntime = unavailableProviderRuntime): ProviderRuntimeSlot {
  let current = initial;
  return {
    get current() {
      return current;
    },
    get installed() {
      return current !== unavailableProviderRuntime;
    },
    install(runtime) {
      current = runtime;
    },
  };
}
