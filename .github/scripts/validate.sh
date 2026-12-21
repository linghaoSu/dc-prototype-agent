#!/usr/bin/env bash
set -euo pipefail

case "$1" in
  static)
    pnpm guard
    pnpm typecheck
    pnpm lint:craft
    pnpm i18n:check
    pnpm exec tsx scripts/check-server-scope.ts
    node --expose-gc deploy/native-sqlite-smoke.ts "$PWD/apps/daemon" 13.0.3
    node --expose-gc deploy/native-sqlite-smoke.ts "$PWD/tools/od-hub" 13.0.3
    node --test deploy/tests/k8s-runtime.test.ts deploy/tests/egress-gateway.test.ts \
      deploy/tests/agent-image.test.ts deploy/tests/od-hub-deploy.test.ts
    pnpm --filter @open-design/contracts exec vitest run
    ;;
  daemon)
    pnpm --filter @open-design/tools-od-hub build
    pnpm --filter @open-design/daemon exec vitest run -c vitest.config.ts \
      tests/routes/requirements-rich-draft.test.ts \
      tests/routes/workbench-routes.test.ts \
      tests/fig-prototype/shared-library.test.ts \
      tests/fig-prototype/library-repository.test.ts \
      tests/fig-prototype/samples.test.ts \
      tests/transcript-export.test.ts \
      tests/cli/workbench.test.ts \
      tests/gitlab/gitlab-api-issues.test.ts \
      tests/gitlab/own-line.test.ts
    node deploy/ci/warm-browser.ts
    pnpm --filter @open-design/daemon exec vitest run -c vitest.config.ts --project daemon-browser \
      tests/auth/project-flow-multi-user.test.ts
    pnpm --filter @open-design/daemon exec vitest run -c vitest.config.ts \
      tests/execution-isolation/kubernetes.test.ts \
      tests/execution-isolation/kubernetes-client.test.ts \
      tests/execution-isolation/runs.termination-through-isolation.test.ts \
      tests/execution-isolation/subject-registry.test.ts \
      tests/services/agent-login.test.ts \
      tests/services/agent-login-health.test.ts \
      tests/services/agent-access.test.ts \
      tests/routes/agent-access-gate.test.ts \
      tests/routes/feishu-link.test.ts \
      tests/routes/feishu-requirements-step3.test.ts \
      tests/routes/feishu-comments.test.ts \
      tests/services/feishu-refs-gate.test.ts \
      tests/services/feishu-bot-intake.test.ts \
      tests/auth/cookie-suffix.test.ts \
      tests/project-spec/agent-not-connected.test.ts \
      tests/variant-expansion/expand-run.test.ts \
      tests/services/login-files.test.ts \
      tests/services/login-file-writeback.test.ts \
      tests/design-systems/index.test.ts \
      tests/design-systems/workspace-project-scope.test.ts \
      tests/migration/retired-deploy-credentials.test.ts \
      tests/migration/retired-connector-credentials.test.ts
    pnpm --filter @open-design/daemon exec vitest run -c vitest.config.ts \
      tests/gitlab/public-provider-read.test.ts \
      tests/gitlab/public-read.test.ts \
      tests/gitlab/public-comment-db.test.ts --testTimeout=60000
    pnpm --filter @open-design/daemon exec vitest run -c vitest.config.ts \
      tests/gitlab/agent-read/routes.test.ts \
      tests/gitlab/agent-read/seam-structure.test.ts \
      tests/gitlab/agent-read/cli.test.ts \
      tests/gitlab/agent-read/mcp.test.ts \
      tests/gitlab/agent-read/boot-switch.test.ts \
      tests/gitlab/agent-read/local-credential.test.ts \
      tests/gitlab/agent-read/single-user.test.ts \
      tests/gitlab/agent-read/cli-config.test.ts \
      tests/gitlab/agent-read/clone.test.ts \
      tests/gitlab/agent-read/prompt-context.test.ts \
      tests/prompts/gitlab-read.test.ts \
      tests/execution-isolation/process.test.ts --testTimeout=60000
    pnpm --filter @open-design/e2e exec vitest run -c vitest.config.ts \
      tests/scripts/agent-gitlab-read-guards.test.ts
    pnpm --filter @open-design/daemon exec vitest run -c vitest.config.ts \
      tests/project-cli.test.ts -t 'forwards an explicit legacy approval and both compare preconditions through the existing request-file handler'
    pnpm --filter @open-design/daemon exec vitest run -c vitest.config.ts \
      tests/services/project-flow.test.ts \
      tests/services/project-flow-semantics.test.ts \
      tests/services/project-flow-viewer.test.ts \
      tests/services/prototype-dependencies.test.ts \
      tests/project-document-delivery-server.test.ts \
      tests/run-artifact-fs.test.ts \
      tests/runtimes/project-document-delivery.test.ts \
      tests/project-spec/merge.test.ts \
      tests/requirements-doc/service.test.ts \
      tests/requirements-doc/cli.test.ts \
      tests/requirements-doc/guards.test.ts \
      tests/requirements-doc/routes.test.ts \
      tests/requirements-doc/multi.test.ts \
      tests/project-outline/service.test.ts \
      tests/project-outline/cli.test.ts \
      tests/project-outline/routes.test.ts \
      tests/project-outline/merge.test.ts \
      tests/project-outline/annotations.test.ts \
      tests/services/design-runtime/preview-source.test.ts \
      tests/project-tabs-state.test.ts \
      tests/auth/project-tabs-multi-user.test.ts \
      tests/project-tabs-cli.test.ts \
      tests/chat-attachments-upload.test.ts \
      tests/cli-files-write.test.ts \
      tests/annotations/lifecycle.test.ts \
      tests/annotations/annotation-routes.test.ts \
      tests/annotations/run-wiring.test.ts \
      tests/cli/comments.test.ts --testTimeout=60000
    pnpm --filter @open-design/e2e exec vitest run -c vitest.config.ts \
      tests/collab/hub-conformance.test.ts \
      tests/auth/multi-user-credential-routing.test.ts \
      tests/auth/multi-user-credential-route-refusal.test.ts \
      tests/gitlab/agent-read.test.ts --maxWorkers=2 --testTimeout=240000 --hookTimeout=480000
    pnpm --filter @open-design/daemon exec vitest run -c vitest.config.ts \
      tests/connection-test.test.ts \
      tests/cli-automation-owner.test.ts \
      tests/cli-auth-push.test.ts \
      tests/cli-hub-user.test.ts \
      tests/cli-lint.test.ts \
      tests/cli-run-steer.test.ts \
      tests/cli-run-quote.test.ts \
      tests/cli-templates.test.ts \
      tests/message-center-cli.test.ts \
      tests/run-cli.test.ts \
      tests/cli-cold-start.test.ts --testTimeout=60000 --hookTimeout=60000
    pnpm --filter @open-design/daemon exec vitest run -c vitest.config.ts \
      tests/run-failure-admission.test.ts \
      tests/run-failure-classification.test.ts \
      tests/run-failure-account-suspended.test.ts \
      tests/runtimes/service-failure-classification.test.ts \
      tests/runtimes/structured-streams.test.ts \
      tests/routes/conversation-strategy-verdict-history.test.ts \
      tests/routes/chat-proxy-media-seed.test.ts \
      tests/routes/runs-active.test.ts \
      tests/routes/workspace-design-system-default.test.ts \
      tests/collab/created-project-workspace.test.ts \
      tests/collab/workspace-events-authority.test.ts \
      tests/collab/workspace-multi-client-scope.test.ts \
      tests/collab/workspace-projects-hub-wiring.test.ts \
      tests/collab/workspace-switch-warms-caches.test.ts \
      tests/auth/single-user-unchanged.test.ts \
      tests/auth/single-user-unchanged-directory.test.ts \
      tests/auth/multi-user-middleware.test.ts \
      tests/auth/conversation-ownership-multi-user.test.ts \
      tests/collab/conversation-ownership.test.ts \
      tests/langfuse-bridge.test.ts \
      tests/langfuse-bridge-nonblocking.test.ts \
      tests/services/routine-execution-selection.test.ts \
      tests/services/native-workspace-authority.test.ts \
      tests/prompts/host-failure-narration.test.ts --testTimeout=60000 --hookTimeout=60000
    pnpm --filter @open-design/daemon exec vitest run -c vitest.config.ts \
      tests/collab-sync-routes.test.ts \
      tests/collab-cli.test.ts \
      tests/collab-runtime-upload-badge-window.test.ts \
      tests/native-hub-resource-adapter.test.ts \
      tests/routes/project-move-kept-behaviour.test.ts --testTimeout=60000 --hookTimeout=60000
    pnpm --filter @open-design/daemon exec vitest run -c vitest.config.ts \
      tests/sketch-extract/sketch-extract.test.ts \
      tests/design-systems/sketch-link.test.ts \
      tests/design-systems/sketch-impact.test.ts \
      tests/design-systems/gitlab/changelog-unreleased.test.ts \
      tests/design-systems-manifest-lint-cli.test.ts
    pnpm --filter @open-design/daemon exec vitest run -c vitest.config.ts \
      tests/auth/multi-user-preflight.test.ts \
      tests/execution-isolation/contract.test.ts \
      tests/execution-isolation/gitlab-clone-isolation.test.ts \
      tests/auth/log-redaction-credentials.test.ts
    pnpm --filter @open-design/e2e exec vitest run -c vitest.config.ts \
      tests/scripts/guard-f13c-kill-path.test.ts \
      tests/scripts/guard-f13a-boundaries.test.ts
    ;;
  hub)
    pnpm --filter @open-design/tools-od-hub test
    ;;
  web)
    pnpm --filter @open-design/web build
    pnpm --filter @open-design/web exec vitest run -c vitest.config.ts \
      tests/components/PublicGitLabProjectView.test.tsx \
      tests/providers/public-gitlab-comments.test.ts \
      tests/project-route-bootstrap.test.ts \
      tests/components/SettingsDialog.account-multi-user.test.tsx \
      tests/components/SettingsDialog.test.ts \
      tests/runtime/hub-run-failure-ui.test.ts \
      tests/components/account/StatusPill.test.tsx \
      tests/components/account/FeishuLinkBlock.test.tsx \
      tests/components/EntryNavRail.account-identity.test.tsx \
      tests/collab-client.test.ts \
      tests/use-collab.test.tsx \
      tests/router.test.ts \
      tests/components/WorkspaceHome.test.tsx \
      tests/workbench/checkpoint-and-api.test.ts \
      tests/runtime/design-md-parse.test.ts \
      tests/workbench/v020-workbench.test.ts \
      tests/workbench/fig-records.test.ts \
      tests/workbench/w1-3-stages.test.tsx \
      tests/workbench/w1-4-components.test.tsx \
      tests/workbench/WorkbenchApp.test.tsx \
      tests/workbench/w2-m5-features.test.tsx \
      tests/workbench/w3-m6-features.test.tsx \
      tests/workbench/w4-persistence-and-hydration.test.tsx \
      tests/workbench/r5-compliance.test.ts \
      tests/components/auto-open-file.housekeeping.test.ts \
      tests/providers/chat-attachment-files.test.ts \
      tests/i18n/detect-initial-locale.test.ts \
      tests/runtime/annotations/lifecycle-view.test.ts \
      tests/components/AnnotationLifecycle.test.tsx \
      tests/runtime/chat/conversation-ownership.test.ts \
      tests/components/chat/ConversationOwnerNotice.test.tsx
    pnpm --filter @open-design/web exec vitest run -c vitest.config.ts \
      tests/components/ProjectFlow.test.tsx \
      tests/components/FileWorkspace.flow.test.tsx \
      tests/providers/project-flow.test.ts \
      tests/runtime/canvas-viewport.test.ts \
      tests/runtime/use-project-flow-live.test.tsx \
      tests/documents/project-document.test.ts \
      tests/documents/project-document-generation.test.ts \
      tests/runtime/project-document-delivery.test.ts \
      tests/components/ProjectDocumentDeliveryCard.test.tsx \
      tests/components/RequirementsDoc.test.tsx \
      tests/components/DesignFilesPanel.outline.test.tsx --testTimeout=40000 --hookTimeout=60000
    pnpm --filter @open-design/web exec vitest run -c vitest.config.ts \
      tests/components/App.project-create-race.test.tsx \
      tests/components/ProjectView.run-isolation.test.tsx --testTimeout=40000 --hookTimeout=60000 -t 'GitLab scaffold gated beyond the local handoff deadline|unsettled local creation handoff|restores only a same-turn owned document intent after reload|durably queues one retry when the conversation becomes busy'
    pnpm --filter @open-design/web exec vitest run -c vitest.config.ts \
      tests/principal-gate.test.ts \
      tests/runtime/gitlab/share-link.test.ts \
      tests/components/ShareLinkSection.test.tsx \
      tests/runtime/toolbar-overflow.test.ts \
      tests/components/HeaderOverflowMenu.test.tsx \
      tests/components/FileViewer.share-link.test.tsx \
      tests/components/FileWorkspace.tab-close-actions.test.tsx --testTimeout=40000 --hookTimeout=60000
    ;;
  *) echo "Unknown validation lane $1" >&2; exit 1 ;;
esac
