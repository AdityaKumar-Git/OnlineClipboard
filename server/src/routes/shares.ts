import { Router } from 'express';
import { requireAuth } from '../middleware/requireAuth.js';
import {
  createFileShare,
  createShareBody,
  createTextShare,
  deleteShare,
  historyQuery,
  listHistory,
} from '../services/shares.js';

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

/** GET /api/shares?cursor=: the user's HISTORY shares, newest first. `{ items, nextCursor }`. */
sharesRouter.get('/', async (req, res) => {
  const { cursor } = historyQuery.parse(req.query);
  res.json(await listHistory(req.session.userId!, cursor));
});

/** DELETE /api/shares/:id: owner only. `{ id, status: 'DELETED' | 'DELETE_FAILED' }`. */
sharesRouter.delete('/:id', async (req, res) => {
  res.json(await deleteShare(req.session.userId!, req.params.id));
});
