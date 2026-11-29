import { Router } from 'express';
import { requireAuth } from '../middleware/requireAuth.js';
import { disconnectDrive, getUploadTarget } from '../services/drive.js';

export const driveRouter = Router();

driveRouter.use(requireAuth);
driveRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

/**
 * GET /api/drive/token: `{ accessToken, folderId }` for a direct browser upload to the
 * signed-in user's own Drive (the folder is re-verified first). Never returns the refresh token.
 */
driveRouter.get('/token', async (req, res) => {
  res.json(await getUploadTarget(req.session.userId!));
});

/** POST /api/drive/disconnect: revoke the token at Google and clear it. */
driveRouter.post('/disconnect', async (req, res) => {
  await disconnectDrive(req.session.userId!);
  res.status(204).end();
});
