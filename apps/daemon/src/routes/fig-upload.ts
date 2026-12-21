import express, { type Express } from 'express';
import { maxFigRequestBytes } from '../services/fig-prototype/archive-input.js';

// Only the exact POST routes that accept an OpenPencil archive need this
// parser. Keep comments, links, handoffs and all other API requests on the
// normal limit. Authentication and authorization still run in the main stack.
export function registerFigUploadParser(app: Express) {
  app.post(
    [
      '/api/projects/:id/requirements/:reqId/fig',
      '/api/fig-library/open',
      '/api/fig-library/preview',
      '/api/fig-library/publish',
    ],
    express.json({ limit: maxFigRequestBytes }),
  );
}
