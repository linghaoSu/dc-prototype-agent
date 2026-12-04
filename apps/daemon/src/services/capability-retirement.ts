import { CAPABILITY_RETIREMENT_HTTP_STATUS, createCapabilityRetiredError, type RetiredCapability } from '@open-design/contracts';

/** Shared failure for HTTP and internal callers, before source access or mutation. */
export class CapabilityRetiredError extends Error {
  readonly status = CAPABILITY_RETIREMENT_HTTP_STATUS;
  readonly code = 'CAPABILITY_RETIRED' as const;
  readonly retryable = false;
  readonly details;
  constructor(capability: RetiredCapability) {
    const error = createCapabilityRetiredError(capability);
    super(error.message);
    this.name = 'CapabilityRetiredError';
    this.details = error.details;
  }
}

export function retireCapability(capability: RetiredCapability): never {
  throw new CapabilityRetiredError(capability);
}
