import type { Express } from 'express';
import { DESIGN_LOOM_PRODUCT } from '@open-design/contracts';
import type {
  OpenDesignDiscordPresenceResponse,
  OpenDesignGithubLatestReleaseResponse,
  OpenDesignGithubRepoResponse,
} from '@open-design/contracts';
import type { RouteDeps } from '../server-context.js';
import {
  OPEN_DESIGN_DISCORD_INVITE_URL,
  type OpenDesignPublicMetadataService,
} from '../services/open-design-public-metadata.js';

export interface RegisterOpenDesignPublicMetadataRoutesDeps extends RouteDeps<'http'> {
  openDesignPublicMetadata: OpenDesignPublicMetadataService;
  enabled?: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function registerOpenDesignPublicMetadataRoutes(
  app: Express,
  ctx: RegisterOpenDesignPublicMetadataRoutesDeps,
): void {
  const { openDesignPublicMetadata } = ctx;
  const disabled = (_req: unknown, res: { status(code: number): { json(body: unknown): unknown } }) =>
    res.status(404).json({
      error: {
        code: 'OFFICIAL_SERVICE_DISABLED',
        message: 'Official OpenDesign community metadata is disabled on this self-hosted deployment.',
      },
    });

  if (ctx.enabled === false) {
    app.get('/api/github/open-design', disabled);
    app.get('/api/github/open-design/releases/latest', disabled);
    app.get('/api/community/discord', disabled);
    return;
  }

  app.get('/api/github/open-design', async (_req, res) => {
    try {
      const stats = await openDesignPublicMetadata.readGithubRepoStats();
      const payload: OpenDesignGithubRepoResponse = {
        repo: new URL(DESIGN_LOOM_PRODUCT.repositoryUrl).pathname.slice(1),
        stargazers_count: stats.stargazersCount,
        fetchedAt: stats.fetchedAt,
        stale: stats.stale,
      };
      res.json(payload);
    } catch (error) {
      res.status(502).json({ error: errorMessage(error) });
    }
  });

  app.get('/api/github/open-design/releases/latest', async (_req, res) => {
    try {
      const release = await openDesignPublicMetadata.readLatestReleaseInfo();
      const payload: OpenDesignGithubLatestReleaseResponse = {
        repo: new URL(DESIGN_LOOM_PRODUCT.repositoryUrl).pathname.slice(1),
        tag_name: release.tagName,
        html_url: release.htmlUrl,
        fetchedAt: release.fetchedAt,
        stale: release.stale,
      };
      res.json(payload);
    } catch (error) {
      res.status(502).json({ error: errorMessage(error) });
    }
  });

  app.get('/api/community/discord', async (_req, res) => {
    try {
      const presence = await openDesignPublicMetadata.readDiscordPresence();
      const payload: OpenDesignDiscordPresenceResponse = {
        inviteCode: 'mHAjSMV6gz',
        inviteUrl: OPEN_DESIGN_DISCORD_INVITE_URL,
        onlineCount: presence.onlineCount,
        memberCount: presence.memberCount,
        fetchedAt: presence.fetchedAt,
        stale: presence.stale,
      };
      res.json(payload);
    } catch (error) {
      res.status(502).json({ error: errorMessage(error) });
    }
  });
}
