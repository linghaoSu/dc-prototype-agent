# Native Hub collaboration SSE

Status: current realtime collaboration contract.

## Goal

Design Loom clients should observe workspace, project, member, comment,
presence and resource changes without polling every collection. The Native Hub
event stream provides thin invalidations while HTTP resources remain the
authoritative state.

## Endpoint

`GET /api/v1/collab/events` requires the current user's Hub bearer and
`x-design-loom-workspace-id`. The selected workspace must exist in that user's
fresh directory. Each principal/workspace pair has an independent stream.

The server sends:

- `ready` with listener epoch, health and capability metadata;
- an immediate `heartbeat`, followed by periodic heartbeats;
- `workspace-event` for project, member, comment, presence and resource faces;
- `workspace-directory-changed` when visible groups or role data changed;
- `access-revoked` before closing a stream that lost authority.

Events carry ids, sequence, face and revision metadata. They do not carry
secrets, OAuth grants, complete project content or authoritative permission
snapshots.

## Client behavior

1. Open the stream only after native capability discovery and workspace
   selection succeed.
2. On an event, mark the named face stale and refetch its Native Hub/daemon
   HTTP resource.
3. Coalesce repeated invalidations while a fetch is in flight.
4. If sequence or listener epoch reveals a gap/restart, invalidate every face
   named by the sync digest and perform bounded recovery fetches.
5. On `access-revoked`, clear workspace state before reconnecting. A stale
   cached row cannot keep the workspace readable.
6. Reconnect with capped exponential backoff and jitter. Browser visibility or
   network transitions may trigger one immediate retry.

## Server behavior

The Hub writes durable change/audit state and its event-outbox row in the same
transaction. Relay publication happens after commit. Consumers may see an
event more than once; handlers must be idempotent.

Presence is lease-based and may be process-local. A presence event is a hint to
refetch the roster and never grants membership. Directory/member removal wins
over a later-arriving cached presence update.

Backpressure is bounded. A slow client is disconnected and recovers through
the digest/HTTP path rather than causing unbounded memory growth. Heartbeats
and health metadata distinguish an idle stream from a dead relay.

## Security

- Authenticate before writing SSE headers.
- Validate the workspace for the current principal on connect and on authority
  invalidation.
- Never share one upstream connection or event queue across principals.
- Do not log bearer keys, cookies, payload bodies or GitLab tokens.
- Anonymous GitLab-public project reads do not use this authenticated event
  stream; each request revalidates repository visibility and namespace binding.

## Acceptance

- Two users in one group receive the same committed project/comment update.
- Two users in different groups never receive each other's ids or events.
- Duplicate and reordered events converge after the HTTP refetch.
- Hub restart changes the listener epoch and causes bounded full-face refresh.
- Membership removal emits/observes revocation and closes access promptly.
- A slow reader is disconnected without growing the server queue unboundedly.
- Presence expiration and process restart cannot preserve a false member.
