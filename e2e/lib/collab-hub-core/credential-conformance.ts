// P1 credential-scope conformance, shared by the fake hub and the real one.
//
// `runHubConformance` (conformance.ts) runs it as `http.credentials.route`
// against the fake collaboration hub; tools/od-hub/tests/credential-conformance.test.ts
// loads this same file and runs it against an in-process tools/od-hub server, so
// one set of assertions pins both. Keep this module free of imports: the real
// hub's test project loads it from outside its own TypeScript root.
//
// Shapes asserted are the ones apps/daemon/src/routes/credentials.ts and
// services/credentials/router.ts parse.

export type CredentialConformanceTarget = {
  hubUrl: string;
  /** A team workspace where `owner` is Developer+ (owns credentials) and `member` is a Developer. */
  workspaceId: string;
  owner: { controlKey: string };
  member: { controlKey: string; role: 'owner' | 'admin' | 'member' };
  /** The owner's odr_ runtime key (reveal routes and revoked-running). */
  ownerRuntimeKey: string;
  /** Unique suffix so repeated runs against one hub do not collide. */
  runId: string;
  timeoutMs: number;
};

export type ConformanceAssert = (condition: unknown, detail: string) => void;

export async function checkCredentialRouteConformance(target: CredentialConformanceTarget, ok: ConformanceAssert): Promise<void> {
  const call = async (path: string, key: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: unknown }> => {
    const response = await fetch(new URL(path, target.hubUrl), {
      method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${key}`, accept: 'application/json', ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(target.timeoutMs),
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: response.status, body };
  };
  const owner = target.owner.controlKey;
  const secret = `sk-conf-${target.runId}-value`;
  const purpose = { kind: 'run', daemonInstanceId: `conf-${target.runId}`, runId: `run-cred-${target.runId}`, agentId: 'claude' };
  const createBody = { name: `conf ${target.runId}`, kind: 'native-api-key', agents: ['claude'], envName: 'ANTHROPIC_API_KEY', secret };
  const viaRuntime = await call('/api/v1/me/credentials', target.ownerRuntimeKey, { method: 'POST', body: createBody });
  ok(viaRuntime.status === 403 && (viaRuntime.body as { error?: unknown }).error === 'control_key_required', `create via odr_ must be 403 control_key_required (got ${viaRuntime.status})`);
  const secretSettings = await call('/api/v1/me/credentials', owner, { method: 'POST', body: { ...createBody, settings: { apiKey: 'x' } } });
  ok(secretSettings.status === 400 && (secretSettings.body as { error?: unknown }).error === 'invalid_settings', `secret-shaped settings keys must be 400 invalid_settings (got ${secretSettings.status})`);
  const created = await call('/api/v1/me/credentials', owner, { method: 'POST', body: createBody });
  ok(created.status === 201, `create via odc_ must be 201 (got ${created.status})`);
  const credential = created.body as { id?: string; ownerHubUserId?: unknown; tail?: unknown; origin?: unknown; status?: unknown; envName?: unknown };
  ok(typeof credential.id === 'string' && /^cred_/.test(credential.id), 'a stored credential id starts with cred_');
  ok(credential.tail === secret.slice(-4) && credential.origin === 'stored' && credential.status === 'active' && credential.envName === 'ANTHROPIC_API_KEY', 'create answers the CredentialWire shape');
  ok(!JSON.stringify(created.body).includes(secret), 'create must not echo the secret');
  const id = credential.id!;
  const listed = await call('/api/v1/me/credentials', owner);
  ok(listed.status === 200 && ((listed.body as { credentials?: Array<{ id?: unknown }> }).credentials ?? []).some((c) => c.id === id), 'the list carries the new credential');
  ok(!JSON.stringify(listed.body).includes(secret), 'the list must not carry the secret');

  const bound = await call('/api/v1/credential-bindings', owner, { method: 'PUT', body: { scope: `workspace:${target.workspaceId}`, runner: 'claude', credentialId: id } });
  ok(bound.status === 201 && (bound.body as { created?: unknown }).created === true, `the first workspace binding must be 201 created (got ${bound.status})`);
  const binding = (bound.body as { binding?: { id?: string; scope?: unknown; canUnbind?: unknown; owner?: { hubUserId?: unknown } | null } }).binding;
  ok(typeof binding?.id === 'string' && /^cbd_/.test(binding.id) && binding.scope === `workspace:${target.workspaceId}` && binding.canUnbind === true, 'the binding names its scope and is unbindable by its creator');
  ok(binding?.owner?.hubUserId === credential.ownerHubUserId, 'the binding names the credential owner');
  const mismatch = await call('/api/v1/credential-bindings', owner, { method: 'PUT', body: { scope: `workspace:${target.workspaceId}`, runner: 'codex', credentialId: id } });
  ok(mismatch.status === 400 && (mismatch.body as { error?: unknown }).error === 'runner_mismatch', `binding to a runner the credential cannot drive must be 400 runner_mismatch (got ${mismatch.status})`);
  const listedBindings = await call(`/api/v1/credential-bindings?scope=${encodeURIComponent(`workspace:${target.workspaceId}`)}`, target.member.controlKey);
  ok(listedBindings.status === 200 && ((listedBindings.body as { bindings?: Array<{ id?: unknown; canUnbind?: unknown }> }).bindings ?? []).some((b) => b.id === binding!.id && b.canUnbind === (target.member.role === 'owner' || target.member.role === 'admin')), 'a workspace member lists the binding; unbind follows Maintainer+');

  const routeBody = { projectId: null, workspaceId: target.workspaceId, runner: 'claude' };
  const preview = await call('/api/v1/credential-route', target.member.controlKey, { method: 'POST', body: routeBody });
  const previewBody = preview.body as { ok?: unknown; layer?: unknown; bindingId?: unknown; credential?: { id?: unknown }; secret?: unknown };
  ok(preview.status === 200 && previewBody.ok === true && previewBody.layer === 'workspace' && previewBody.bindingId === binding!.id && previewBody.credential?.id === id, 'a Developer member previews the workspace route');
  ok(previewBody.secret === undefined && !JSON.stringify(preview.body).includes(secret), 'a preview never carries the secret');
  const revealViaControl = await call('/api/v1/credential-route', owner, { method: 'POST', body: { ...routeBody, reveal: true, purpose } });
  ok(revealViaControl.status === 403 && (revealViaControl.body as { error?: unknown }).error === 'runtime_key_required', `a reveal route via odc_ must be 403 runtime_key_required (got ${revealViaControl.status})`);
  const revealed = await call('/api/v1/credential-route', target.ownerRuntimeKey, { method: 'POST', body: { ...routeBody, reveal: true, purpose } });
  const revealedSecret = (revealed.body as { secret?: { type?: unknown; value?: unknown; envName?: unknown } }).secret;
  ok(revealed.status === 200 && revealedSecret?.type === 'value' && revealedSecret.value === secret && revealedSecret.envName === 'ANTHROPIC_API_KEY', 'a reveal route via odr_ returns the value under secret');
  const audit = await call(`/api/v1/me/credentials/${encodeURIComponent(id)}/audit`, owner);
  const actions = ((audit.body as { entries?: Array<{ action?: unknown; details?: { runId?: unknown } }> }).entries ?? []);
  ok(audit.status === 200 && actions.some((e) => e.action === 'credential_used' && e.details?.runId === purpose.runId), 'the reveal writes one credential_used row naming the run');

  // Layer order and refusal: project > workspace, and a refused top layer never
  // falls through to a wider one that would route (credential-scopes.md, C4).
  const projectId = `conf-p-${target.runId}`;
  const projectRoute = { ...routeBody, projectId };
  const projectBound = await call('/api/v1/credential-bindings', owner, { method: 'PUT', body: { scope: `project:${projectId}`, workspaceId: target.workspaceId, runner: 'claude', credentialId: id } });
  ok(projectBound.status === 201, `a project binding with its governing workspace is 201 (got ${projectBound.status})`);
  const second = await call('/api/v1/me/credentials', owner, { method: 'POST', body: { ...createBody, name: `conf ${target.runId} wide`, secret: `${secret}-wide` } });
  ok(second.status === 201, `a second credential is 201 (got ${second.status})`);
  const secondId = (second.body as { id?: string }).id!;
  const secondBound = await call('/api/v1/credential-bindings', owner, { method: 'PUT', body: { scope: `workspace:${target.workspaceId}`, runner: 'claude', credentialId: secondId } });
  ok(secondBound.status === 201, `binding the second credential at the workspace is 201 (got ${secondBound.status})`);
  const wide = await call('/api/v1/credential-route', owner, { method: 'POST', body: routeBody });
  ok((wide.body as { ok?: unknown; credential?: { id?: unknown } }).ok === true && (wide.body as { credential?: { id?: unknown } }).credential?.id === secondId, 'the newest workspace binding is the workspace top');
  const narrow = await call('/api/v1/credential-route', owner, { method: 'POST', body: projectRoute });
  ok((narrow.body as { ok?: unknown; layer?: unknown; credential?: { id?: unknown } }).ok === true && (narrow.body as { layer?: unknown }).layer === 'project' && (narrow.body as { credential?: { id?: unknown } }).credential?.id === id, 'a project binding outranks the workspace layer');
  const disabled = await call(`/api/v1/me/credentials/${encodeURIComponent(id)}`, owner, { method: 'PATCH', body: { status: 'disabled' } });
  ok(disabled.status === 200 && (disabled.body as { status?: unknown }).status === 'disabled', `the owner disables the credential (got ${disabled.status})`);
  const refused = await call('/api/v1/credential-route', owner, { method: 'POST', body: projectRoute });
  const refusedBody = refused.body as { ok?: unknown; reason?: unknown; layer?: unknown; credential?: unknown };
  ok(refused.status === 200 && refusedBody.ok === false && refusedBody.reason === 'credential_disabled' && refusedBody.layer === 'project' && refusedBody.credential === undefined,
    'a refused project binding answers credential_disabled at the project layer and never falls through to the routable workspace binding');
  const enabled = await call(`/api/v1/me/credentials/${encodeURIComponent(id)}`, owner, { method: 'PATCH', body: { status: 'active' } });
  ok(enabled.status === 200, `the owner re-enables the credential (got ${enabled.status})`);
  const secondDeleted = await call(`/api/v1/me/credentials/${encodeURIComponent(secondId)}`, owner, { method: 'DELETE' });
  ok(secondDeleted.status === 204, `deleting a credential removes it with its bindings (got ${secondDeleted.status})`);

  const unbound = await call(`/api/v1/credential-bindings/${encodeURIComponent(binding!.id!)}`, owner, { method: 'DELETE' });
  ok(unbound.status === 204, `the creator unbinds (got ${unbound.status})`);
  const revoked = await call(`/api/v1/credentials/${encodeURIComponent(id)}/revoked-running`, target.ownerRuntimeKey, { method: 'POST', body: { route: routeBody, bindingId: binding!.id, runId: purpose.runId, purpose } });
  ok(revoked.status === 200 && (revoked.body as { revoked?: unknown; reason?: unknown }).revoked === true && (revoked.body as { reason?: unknown }).reason === 'binding_removed', 'a live run of a removed binding is revoked (binding_removed)');
  const after = await call('/api/v1/credential-route', target.ownerRuntimeKey, { method: 'POST', body: { ...routeBody, reveal: true, purpose } });
  ok(after.status === 200 && (after.body as { ok?: unknown; reason?: unknown }).ok === false && (after.body as { reason?: unknown }).reason === 'no_binding', 'with no binding left the route answers no_binding');
  const deleted = await call(`/api/v1/me/credentials/${encodeURIComponent(id)}`, owner, { method: 'DELETE' });
  ok(deleted.status === 204, `the owner deletes the credential (got ${deleted.status})`);
}
