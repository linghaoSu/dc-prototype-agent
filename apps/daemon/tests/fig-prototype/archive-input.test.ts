import { once } from 'node:events';
import express, { type ErrorRequestHandler } from 'express';
import { expect, it } from 'vitest';
import { registerFigUploadParser } from '../../src/routes/fig-upload.js';
import { decodeFigUpload, maxFigArchiveBytes } from '../../src/services/fig-prototype/archive-input.js';

it('checks the decoded size including base64 padding for both native and library imports', () => {
  // A one-byte excess can have exactly the same encoded length as a valid file.
  const data = Buffer.alloc(maxFigArchiveBytes + 1);
  data.writeUInt32BE(0x504b0304);
  const tooLarge = data.toString('base64');
  const limit = data.subarray(0, maxFigArchiveBytes).toString('base64');
  expect(tooLarge.length).toEqual(limit.length);
  expect(decodeFigUpload(limit)?.length).toBe(maxFigArchiveBytes);
  for (const value of [tooLarge, 'UEsDB***', 'UEsDB', null, 'QUJDRA=='])
    expect(decodeFigUpload(value)).toBeNull();
});

it('allows larger FIG archives only on the four upload endpoints without bypassing later middleware', async () => {
  const app = express();
  registerFigUploadParser(app);
  app.use(express.json({ limit: '4mb' }));
  app.use((req, res) => {
    if (!req.get('x-test-user')) return res.sendStatus(401);
    return res.json({ length: req.body.fileBase64.length });
  });
  const errors: ErrorRequestHandler = (error, _req, res, _next) => res.sendStatus(error.status ?? 500);
  app.use(errors);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('missing HTTP port');
    const url = 'http://127.0.0.1:' + address.port + '/api/';
    const encoded = Buffer.alloc(3_240_664);
    encoded.writeUInt32BE(0x504b0304);
    const fileBase64 = encoded.toString('base64');
    const body = JSON.stringify({ action: 'native', fileBase64 });
    const send = (target: string, method = 'POST', loggedIn = true) =>
      fetch(url + target, {
        method,
        body,
        headers: { 'Content-Type': 'application/json', 'x-test-user': loggedIn ? 'member' : '' },
      });
    const design = 'projects/p/requirements/r/fig';
    for (const endpoint of [
      design + '?screen=one',
      'fig-library/open',
      'fig-library/preview',
      'fig-library/publish',
    ]) {
      const result = await send(endpoint);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ length: fileBase64.length });
    }
    expect((await send(design, 'POST', false)).status).toBe(401);
    expect((await send(design, 'PUT')).status).toBe(413);
    for (const endpoint of [
      design + '/deliveries',
      'fig-library/preview/test',
      'projects/p/fig-library/sync',
    ]) {
      expect((await send(endpoint)).status).toBe(413);
    }
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
});
