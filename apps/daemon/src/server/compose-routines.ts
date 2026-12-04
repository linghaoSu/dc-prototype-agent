// Composition root, routines cluster (#24b step 4 batch 2, moved out of
// `startServer` in `server.ts`).
//
// F13b owner binding for Automations: the routine OWNER's actor resolver and
// the scheduled-run gate, the owner-key-rejected handler (revokes the owner's
// sessions), the execution-selection resolver (owner settings → agent), and
// `registerRoutineRoutes`. The run handler `routineService.setRunHandler(...)`
// stays in `server.ts` next to `startChatRun`, which it calls (step 5).
//
// Pure move: bodies are the previous statements with `host.` on the root values
// they read. Type-checked.

import { detectAgents } from '../agents.js';
import { readAppConfig } from '../app-config.js';
import type { PreparedMultiUserAuth } from '../auth/multi-user-preflight.js';
import type { RunActor } from '../auth/principal.js';
import type { SessionStore } from '../auth/session-store.js';
import { registerRoutineRoutes } from '../routes/routine.js';
import type { RoutineService } from '../routines.js';
import { createRoutineExecutionSelectionResolver } from '../services/routine-execution-selection.js';
import { createRoutineOwnerActorResolver, createRoutineOwnerKeyRejectedHandler } from '../services/routine-owner-actor.js';

import type Database from 'better-sqlite3';
import type { Express } from 'express';
/** What the Routines cluster reads from the composition root. */
export interface RoutinesComposeContext {
  RUNTIME_DATA_DIR: string;
  readonly routineService: RoutineService;
  multiUser: boolean;
  principalAuth: PreparedMultiUserAuth | null;
  readonly onHubUserInvalidated: (hubUserId: string) => void;
  sessions: () => SessionStore;
  backgroundRunActor: () => RunActor | null;
  runActorForRequest: (req: unknown) => RunActor | null;
  memoryDataDirForRequest: (req: unknown) => string | null;
  app: Express;
  db: Database.Database;
  isAdminUser: (hubUserId: string) => boolean;
}

export type RoutinesServices = ReturnType<typeof composeRoutines>;

export function composeRoutines(host: RoutinesComposeContext) {

  // Each routine fire resolves an agent, prepares project/conversation state,
  // and dispatches into the same chat runner used by manual runs.
  // F13b §3.3: a scheduled slot runs with the OWNER's most recent valid daemon
  // session (multi-user) or the machine owner's implicit login (local). No
  // owner / owner signed out → a persisted skip, never a run (I6).
  const resolveRoutineOwnerActor = host.multiUser && host.principalAuth
    ? createRoutineOwnerActorResolver({ sessions: host.sessions, hubUrl: host.principalAuth.hub.hubUrl })
    : null;
  host.routineService.setScheduledRunGate(
    (routine) => {
      if (!host.multiUser || !resolveRoutineOwnerActor) return { skip: false, actor: host.backgroundRunActor() };
      const resolved = resolveRoutineOwnerActor(routine.owner);
      return resolved.ok
        ? { skip: false, actor: resolved.actor, ownerUser: resolved.user }
        : { skip: true, reason: resolved.reason };
    },
    (skipped) => {
      console.info(`[routines] routine_skipped_${skipped.reason} ${JSON.stringify(skipped)}`);
    },
  );
  // F13b I7 — self-heal after the hub rejects the owner's key.
  const handleRoutineOwnerKeyRejected = createRoutineOwnerKeyRejectedHandler({
    revokeAllForUser: (hubUserId, reason) => host.sessions().revokeAllForUser(hubUserId, reason),
    onUserInvalidated: (hubUserId) => host.onHubUserInvalidated(hubUserId),
  });
  const resolveRoutineExecutionSelection = createRoutineExecutionSelectionResolver({
    multiUser: host.multiUser,
    readOwnerSettings: (owner) => host.principalAuth?.hub
      ? host.principalAuth.hub.settings(owner.runtimeKey, 5_000)
      : Promise.resolve({ status: 0, error: 'network' }),
    readLocalAppConfig: () => readAppConfig(host.RUNTIME_DATA_DIR),
    detectLocalAgents: (config) => detectAgents(config.agentCliEnv ?? {}),
  });
  // (#24b step 4: route registration moved ahead of the run handler; no await or
  // listen lies between them, so nothing observes the order.)
  registerRoutineRoutes(host.app, {
    db: host.db,
    paths: { RUNTIME_DATA_DIR: host.RUNTIME_DATA_DIR },
    automationDataDirForRequest: host.memoryDataDirForRequest,
    routines: { routineService: host.routineService },
    // F13b — owner binding; every field is a no-op on a single-user daemon.
    owner: {
      multiUser: host.multiUser,
      runActorForRequest: (req) => host.runActorForRequest(req),
      resolveOwnerActor: resolveRoutineOwnerActor,
      hasLiveSessionForUser: host.multiUser ? (hubUserId) => host.sessions().hasLiveSessionForUser(hubUserId, Date.now()) : null,
      isAdminUser: host.isAdminUser,
    },
  });
  return { resolveRoutineOwnerActor, handleRoutineOwnerKeyRejected, resolveRoutineExecutionSelection };
}
