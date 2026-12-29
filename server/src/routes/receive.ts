import { Router } from 'express';
import { pipeline } from 'node:stream';
import { pinRateLimit } from '../middleware/pinRateLimit.js';
import { openDownload, receiveByPin } from '../services/receive.js';

/** Public (no login), but every route is rate-limited per IP. */
export const receiveRouter = Router();

receiveRouter.use(pinRateLimit);
receiveRouter.use((_req, res, next) => {
  // Shared content must never be cached by browsers or proxies.
  res.setHeader('Cache-Control', 'no-store');
  next();
});

/**
 * GET /api/receive/:pin: `{ kind: 'text', text }` or `{ kind: 'file', fileName, mimeType, sizeBytes }`,
 * plus `expiresInSeconds` (the PIN's remaining lifetime).
 * 404 for unknown/expired PINs, 410 if the file was deleted, 409 if the sender's Drive is disconnected.
 */
receiveRouter.get('/:pin', async (req, res) => {
  res.json(await receiveByPin(req.params.pin));
});

/** GET /api/receive/:pin/download: the file's bytes, streamed from the owner's Drive. */
receiveRouter.get('/:pin/download', async (req, res) => {
  const download = await openDownload(req.params.pin);

  // attachment() writes a safe, RFC 5987-encoded filename; the real type is set after it.
  res.attachment(download.fileName);
  res.setHeader('Content-Type', download.mimeType);
  // Never let a browser sniff an uploaded file into something it renders (e.g. HTML).
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (download.sizeBytes !== null) res.setHeader('Content-Length', String(download.sizeBytes));

  pipeline(download.stream, res, (err) => {
    // Usually the receiver cancelled. Headers are already sent, so just log a safe line.
    if (err && !res.writableEnded) console.error('[receive] download stream ended early:', err.message);
  });
});
