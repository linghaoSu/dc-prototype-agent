import {
  createCapabilityRetiredResponse,
  createOfficialServiceDisabledError,
  OFFICIAL_SERVICE_DISABLED_HTTP_STATUS,
} from '@open-design/contracts';

/** Persisted IDs stay readable; they cannot select or dispatch retired product flows. */
export function pluginRetirement(id: string) {
  if (id === 'od-nextjs-export') {
    return { status: 410, body: createCapabilityRetiredResponse('jsx_artifact') };
  }
  if (id === 'od-plugin-contribute-open-design') {
    return officialPluginSubmissionRetirement();
  }
  return null;
}

export function officialPluginSubmissionRetirement() {
  return {
    status: OFFICIAL_SERVICE_DISABLED_HTTP_STATUS,
    body: { error: createOfficialServiceDisabledError('official_plugin_submission') },
  };
}

export class RetiredPluginError extends Error {
  readonly code;
  readonly status;
  readonly retryable = false;
  readonly details;
  constructor(readonly retirement: NonNullable<ReturnType<typeof pluginRetirement>>) {
    super(retirement.body.error.message);
    this.name = 'RetiredPluginError';
    this.code = retirement.body.error.code;
    this.status = retirement.status;
    this.details = retirement.body.error.details;
  }
}

export function assertPluginCanExecute(id: string, manifestName = id): void {
  const retirement = pluginRetirement(id) ?? pluginRetirement(manifestName);
  if (retirement) throw new RetiredPluginError(retirement);
}

export function assertPluginShareAction(action: string | undefined): void {
  if (action === 'contribute-open-design') throw new RetiredPluginError(officialPluginSubmissionRetirement());
}
