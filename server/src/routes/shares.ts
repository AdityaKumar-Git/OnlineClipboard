import { Router } from 'express';
import { requireAuth } from '../middleware/requireAuth.js';
import { createFileShare, createShareBody, createTextShare } from '../services/shares.js';

export const sharesRouter = Router();

sharesRouter.use(requireAuth);

/** POST /api/shares: create a text or file share and its PIN. Returns `{ id, pin, pinExpiresAt }`. */
sharesRouter.post('/', async (req, res) => {
  const body = createShareBody.parse(req.body);
  const userId = req.session.userId!;
  const created =
    body.kind === 'text' ? await createTextShare(userId, body) : await createFileShare(userId, body);
  res.status(201).json(created);
});
