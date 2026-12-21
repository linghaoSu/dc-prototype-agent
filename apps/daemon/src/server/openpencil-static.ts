import { statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import express, { type Express } from 'express';
import { openPencilEndpoint } from '../services/fig-prototype/editor.js';

const mount = '/api/fig-editor';
export const openPencilAsset =
  /^\/(?:assets\/(?:[\w-]+\/)*[\w.-]+\.(?:js|css|wasm|ttf|woff2|svg|png)|brand\/[\w.-]+\.(?:png|svg)|[\w-]+\.ttf|favicon\.ico|apple-touch-icon\.png|[\w.-]+\.txt|THIRD-PARTY-NOTICES\.md|LICENSE)$/;

// A release can mount its pinned OpenPencil build as first-party application
// code. This is an operator-owned, read-only mount outside all project trees.
// Keep it behind the existing API session gate, including fonts and WASM.
export function registerOpenPencilAssets(
  app: Express,
  publicOrigin: string | undefined,
  directory = process.env.OD_OPENPENCIL_DIR,
  endpoint = openPencilEndpoint(),
) {
  if (!directory) return;
  if (!isAbsolute(directory) || !statSync(join(directory, 'index.html'), { throwIfNoEntry: false })?.isFile())
    throw new Error('OD_OPENPENCIL_DIR requires an absolute directory containing the editor build');
  if (!endpoint || endpoint !== new URL(endpoint).origin + mount + '/')
    throw new Error('OD_OPENPENCIL_URL must point to the mounted editor at ' + mount + '/');
  const origin = new URL(endpoint).origin;
  if (publicOrigin && origin !== new URL(publicOrigin).origin)
    throw new Error('The mounted editor must use the workbench origin');

  const policy = [
    "default-src 'none'",
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "script-src 'wasm-unsafe-eval' " + endpoint,
    "style-src 'unsafe-inline' " + endpoint,
    'worker-src blob: ' + endpoint,
    'connect-src blob: data: ' + endpoint,
    'font-src blob: data: ' + endpoint,
    'img-src blob: data: ' + endpoint,
  ].join('; ');
  const files = express.static(directory, { redirect: false, cacheControl: false, dotfiles: 'deny' });
  app.use(mount, (req, res, next) => {
    const index = req.path === '/';
    const site = req.get('sec-fetch-site');
    const destination = req.get('sec-fetch-dest');
    // Metadata headers can be absent on an HTTP intranet.
    const validFrame =
      req.query.embedder === origin &&
      Object.keys(req.query).length === 1 &&
      (!destination || destination === 'iframe');
    if (
      (req.method !== 'GET' && req.method !== 'HEAD') ||
      (index ? !validFrame : !openPencilAsset.test(req.path)) ||
      req.get('service-worker') ||
      (site && site !== 'same-origin' && site !== 'none')
    ) {
      res.sendStatus(404);
      return;
    }
    res.set({
      'Content-Security-Policy': policy,
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': index ? 'private, no-store' : 'private, no-cache',
    });
    files(req, res, (error) => {
      if (error) next(error);
      else res.sendStatus(404);
    });
  });
}
