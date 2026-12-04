# Multi-user Kubernetes deployment

Design Loom runs one daemon, one Native Hub and scoped agent Pods in the
`design-loom` namespace. The daemon serves both the web UI and API. Agents use
native Kubernetes execution; there is no Docker socket, Docker Engine or
Compose service runtime. Images are built only on GitLab `main` (and, for the
separate `next` environment, `next`) through the
[image pipeline](../../deploy/ci/README.md). This guide describes the legacy
environment; the `next` environment in namespace `design-loom-next`, with
independent data, has its own runbook: [README-next](../../deploy/k8s/README-next.md).

## Target and storage

The deployment target is the cluster accessed through `192.0.2.140`. The
manifests in a **`main`** checkout's `deploy/k8s` expose the daemon at
`http://192.0.2.140:31456` and the Hub at `http://192.0.2.140:31890`.
Each SQLite store has exactly one StatefulSet replica.

This cluster has no StorageClass. Before deployment, provision two owned local
PersistentVolumes with `Retain` reclaim policy and node affinity to the selected
data node. `daemon-data` binds the 20 GiB `design-loom-daemon` volume. The Hub
starts from a new empty store: `hub-data-v2` binds the 10 GiB
`design-loom-hub-v2` volume whose local path is
`/var/lib/design-loom/hub-v2`. Do not bind `hub-data-v2` to an earlier Hub
volume or copy an earlier Hub database into it. Do not adopt CI Agent or AX
volumes. The deployment selected `worker-02` after checking its capacity; the
live PV node affinity is the authoritative scheduling constraint.

Keep restored files owned by UID/GID `1001`, retaining their original modes.
The manifests deliberately omit `fsGroup` so Kubernetes does not recursively
change private login-file permissions. Do not add an image catalogue copy or
an initialization step that overwrites restored projects or design systems.
All daemon-managed paths follow the [root data-directory contract](../../AGENTS.md#daemon-data-directory-contract).

The daemon derives agent volume scopes from the resolved data root. Each agent
mounts only the requester's home, selected working tree, run scratch and read-only
projection; private sibling Git directories, SQLite and master keys remain
outside its mounts. Agent Pods use the daemon's node from the Downward API, so
both can mount the same RWO volume. RWO allows multiple Pods on one node;
[the volume access mode](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#access-modes)
is not a multi-writer SQLite guarantee. Do not scale these StatefulSets or move
active executions across nodes as an availability mechanism.

## Secrets and authentication

Create these Secrets only in `design-loom`, using a private configuration source
and API/stdin transfer. Do not put credential values in Git, shell arguments,
logs or generated public manifests.

| Secret | Required content | Notes |
| --- | --- | --- |
| `design-loom-registry` | Docker registry auth for `your container registry` | Type `kubernetes.io/dockerconfigjson`; scoped image pull credential |
| `design-loom-daemon-env` | `OD_API_TOKEN`, `OD_SESSION_ENC_KEY` | Preserve the existing keys; optional existing `OD_ADMIN_USERS` belongs here |
| `design-loom-hub-env` | `TOKEN_ENC_KEY`, `GITLAB_OAUTH_CLIENT_ID`, `GITLAB_OAUTH_CLIENT_SECRET` when confidential | Generate the epoch-2 Hub key independently; do not copy the retired Hub keyring. `TOKEN_ENC_KEYS_PREVIOUS` is only for a later rotation performed within epoch 2. `HUB_ADMIN_USERS` and GitLab policy settings remain optional |

Nonsecret runtime URLs and Kubernetes settings live in ConfigMaps. Avoid
copying obsolete endpoint variables into these Secrets: Secret env values
would override the ConfigMaps. `OD_HUB_URL` uses the browser-reachable Hub
NodePort origin, matching `HUB_PUBLIC_URL`: the daemon also uses this URL in its
browser login redirect. Do not replace it with a cluster-internal service name.

The supplied private-network HTTP endpoints enable the existing daemon and
Hub HTTP opt-ins. The Hub's allowed daemon redirect must exactly match the
daemon public origin. Register
`http://192.0.2.140:31890/console/oauth/callback` in the actual GitLab OAuth
application before activation. A healthy HTTP endpoint does not prove browser
login: verify a fresh OAuth return, daemon key exchange and directory refresh.
The epoch-2 Hub starts empty, so every user completes a fresh GitLab login and
the new Hub stores only envelopes created with its epoch-2 key. Never restore
the retired Hub database or keyring into this claim. [Hub configuration](../../tools/od-hub/README.md)
describes later key rotation within epoch 2.

The daemon's ServiceAccount can create, get, list and delete Pods and execute
commands in this namespace only. `pods/exec` permits both `create` and `get` for
SPDY and modern WebSocket transports. Hub and agent ServiceAccounts do not
mount API tokens; agents have no RoleBinding. A NetworkPolicy denies incoming
connections to execution Pods. Verify that the cluster's CNI actually enforces
this policy before accepting multi-user isolation.

## Image selection and activation

Start with the successful pipeline's `release/images.json` or `images.env`.
In a deployment checkout, set each Kustomize image to the corresponding
`repository@sha256:…` reference. The custom image FieldSpec also replaces the
agent image in `OD_AGENT_IMAGE`, so the daemon and its execution Pods use the
same release. The checked-in `unpublished` tags intentionally do not name a
working release.

Deploy this environment only from a checkout of `main`: render with
`kubectl kustomize deploy/k8s` there. Never render or apply it from the
`next` branch, whose `deploy/k8s` holds only the next environment. Inspect
the complete output before applying it. Confirm the namespace, both PVC bindings, all three digests and
Secret names. Apply only to the verified target context after storage, restored
data, Secrets and OAuth configuration are ready. Readiness probes check
`/api/health` and `/healthz`; functional acceptance additionally checks a real
agent exec and login, documents and Flow PNG capture, GitLab fetch/history and
complete-project sharing. Retain the source commit, CI pipeline, image digests
and rendered manifest as the release receipt.

## Migration from 120 and cleanup

Inventory the existing data and stop writes before the final transfer. Back up
the daemon's complete resolved data root. Archive the previous Hub image,
volume and matching keyring together as an offline rollback unit only. Restore
and verify the daemon data, including file counts, content hashes, SQLite
integrity and row counts, from an independent backup before startup. Start the
Hub against the empty `hub-data-v2` claim; do
not migrate, replay or make runtime-compatible the previous Hub database. On
first open, the Hub writes schema epoch 2; an unmarked or different-epoch file
fails startup before `schema_migrations` is created. Hub users then complete a
fresh GitLab login. Hub initialization must not seed a default catalogue over
restored daemon-owned user content.

Keep the old deployment and its previous Hub volume available as a separate
rollback unit until the new deployment passes authentication, data and product
acceptance. A rollback switches the old Hub image, archived volume and matching
keyring together; the old database is never mounted by the new Hub. Once 140 is
accepted, clean the Design Loom containers, images, configuration, runtime data and temporary
artifacts on 120 using the recorded inventory. Preserve unrelated services and
resources, and keep the verified recoverable backup outside the cleanup scope.
