# F14i — Connect an existing managed project to GitLab

This slice connects a fresh managed local project to a GitLab repository. The
system is still prelaunch, so it has a hard data boundary: shared-project data
from earlier prototypes is unsupported and is never migrated by this flow.

## Supported source

`POST /api/projects/:id/gitlab/connect` accepts only a personal managed project
whose active `workspace_projects` row was created by the requester. The source
must have an in-tree F13e repository and a valid `main` head. A project with a
prelaunch shared-project owner is rejected with
`GITLAB_CONNECT_HISTORY_INVALID` and
`details.reason === 'prelaunch-shared-project'`. Workspace roles do not bypass
that refusal.

Other refusals remain typed and happen before a scaffold row is written:

- imported folder: `GITLAB_CONNECT_IMPORTED_FOLDER`;
- already GitLab-backed: `GITLAB_CONNECT_ALREADY_GITLAB`;
- invalid, read-only, or outside history: `GITLAB_CONNECT_HISTORY_INVALID`;
- placeholder, revoked, or inactive copy: `GITLAB_CONNECT_NOT_OWNER_COPY`;
- another connection in progress: `SCAFFOLD_IN_PROGRESS`;
- source creator or write authority mismatch: `GITLAB_CONNECT_FORBIDDEN`.

There is no compatibility migration, no shared-resource deletion step, and no
administrator override for an unsupported source. Create a fresh managed
project before connecting it to GitLab.

## State machine

```
verify_access → create_repo → bootstrap(connect) → protect
              → protect_tags(skip) → own_line → probe_pages → READY
```

The persisted source is exactly:

```ts
interface ConnectSource {
  kind: 'existing';
  priorHead: string;
  workspaceTransition?: {
    source: {
      workspaceId: string;
      workspaceMemberId: string;
      createdByWorkspaceMemberId: string | null;
    };
    destination: GitLabWorkspaceDestination;
  };
}
```

`bootstrap(connect)` operates on `PROJECTS_DIR/<id>/.git`. It flushes pending
edits, requires the current head to equal `priorHead`, adds the daemon-owned
history and Pages files as one `OD-Kind: connect` commit, and uses the existing
single-use bootstrap ticket for the only push to GitLab `main`. Protection and
the requester's own work line follow through the normal F14d/F14c seams.

`metadata.gitlab`, the GitLab history mode, and the workspace rebind are
committed together only at READY. Until then the project stays a working
managed project. A failed run is retryable and never switches project
authority early.

## Contract and user surfaces

The scaffold step contract is:

```ts
export const GITLAB_SCAFFOLD_STEPS = [
  'verify_access',
  'create_repo',
  'bootstrap',
  'protect',
  'protect_tags',
  'own_line',
  'probe_pages',
] as const;
```

`ConnectProjectResponse.source.kind` is always `managed`. The CLI and Web sheet
describe preservation of the managed version history and show only the steps
above. The connect affordance is offered only for an eligible personal managed
project; a team-bound prelaunch project cannot enter this flow.

## Verification

- `tests/gitlab/connect.test.ts`: prior first-parent history and run ids land
  verbatim; exactly one default-branch push; retries adopt the pushed commit;
  READY performs the authority switch.
- `tests/gitlab/connect-refusals.test.ts`: unsupported shared data and every
  other source-authority mismatch fail before writes.
- `tests/auth/gitlab-associate.test.ts`: a source with a real prelaunch shared
  catalog record is rejected for preview and confirmation, with no push or
  scaffold row.
- `tests/gitlab/token-never-leaks.test.ts`: the managed connect path does not
  disclose leased credentials.
- `tests/gitlab/cli-connect.test.ts` and Web component tests: progress and copy
  match the reduced step set and response contract.

## Decisions

| Point | Resolution |
|---|---|
| History transfer | Push the existing F13e `main` with one daemon-owned commit on top. |
| Default-branch authority | Reuse the F14d `BootstrapTicket`; no second `main` push path. |
| Authority switch | Write GitLab metadata and rebind the workspace only at READY. |
| Prelaunch shared data | Reject it. The test-stage product carries no migration or dual-read path. |
| Imported folders | Reject them because Design Loom does not own their repository history. |
| Failed connect | Keep the managed project operational and retry from fresh preflight state. |

The in-tree repository remains inert after READY. Removing that redundant local
copy is a separate storage cleanup concern and must not create another active
history source.
