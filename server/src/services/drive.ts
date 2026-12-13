import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { describeGoogleError, driveFor, googleErrorStatus, isDriveApiDisabled } from '../lib/google.js';
import { prisma } from '../lib/prisma.js';
import { decrypt, encrypt } from './crypto.js';
import { DRIVE_FILE_SCOPE, revokeGoogleToken, type DriveGrant } from './googleAuth.js';
import { cacheAccessToken, clearCachedAccessToken, driveNotConnected, withDriveToken } from './tokens.js';

export const APP_FOLDER_NAME = 'Online Clipboard';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Returns the id of the user's app folder, creating it if there is none or the saved one is
 * gone (deleted or trashed). Folders are tracked by id, never looked up by name.
 */
export async function ensureAppFolder(accessToken: string, folderId: string | null): Promise<string> {
  try {
    return await findOrCreateAppFolder(accessToken, folderId);
  } catch (err) {
    // Google's own wording (it names the Cloud project). Safe summary only, never the error object.
    console.error('[drive] app folder check/create failed:', describeGoogleError(err));
    if (isDriveApiDisabled(err)) {
      throw new AppError(
        503,
        'DRIVE_API_DISABLED',
        'The Google Drive API is not enabled for this app’s Google Cloud project',
      );
    }
    throw err;
  }
}

async function findOrCreateAppFolder(accessToken: string, folderId: string | null): Promise<string> {
  const drive = driveFor(accessToken);

  if (folderId) {
    try {
      const { data } = await drive.files.get({ fileId: folderId, fields: 'id, trashed, mimeType' });
      if (data.id && !data.trashed && data.mimeType === FOLDER_MIME) return data.id;
    } catch (err) {
      if (googleErrorStatus(err) !== 404) throw err;
    }
  }

  const { data } = await drive.files.create({
    requestBody: { name: APP_FOLDER_NAME, mimeType: FOLDER_MIME },
    fields: 'id',
  });
  if (!data.id) throw new AppError(502, 'DRIVE_FOLDER_FAILED', 'Could not create the Drive folder');
  return data.id;
}

export const MAX_FILE_BYTES = env.MAX_FILE_SIZE_MB * 1024 * 1024;

/** Logs a Drive failure (safe summary only) and turns it into a 502 for the client. */
export function driveUnavailable(err: unknown, what: string): AppError {
  console.error(`[drive] ${what} failed:`, describeGoogleError(err));
  return new AppError(502, 'GOOGLE_UNAVAILABLE', 'Could not reach Google Drive. Please try again.');
}

export interface AppFolderFile {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
}

const fileNotFound = () =>
  new AppError(404, 'FILE_NOT_FOUND', 'That file was not found in your Online Clipboard Drive folder');

/**
 * Reads a file's metadata from Drive and checks it is a live, binary file in the user's app
 * folder. A 401 is rethrown as-is so `withDriveToken` can retry with a fresh token.
 */
export async function getAppFolderFile(
  accessToken: string,
  fileId: string,
  folderId: string,
): Promise<AppFolderFile> {
  let data;
  try {
    ({ data } = await driveFor(accessToken).files.get({
      fileId,
      fields: 'id, name, mimeType, size, parents, trashed',
    }));
  } catch (err) {
    const status = googleErrorStatus(err);
    // drive.file can only see files this app created, so a stranger's id is a 404 too.
    if (status === 404) throw fileNotFound();
    if (status === 401) throw err;
    throw driveUnavailable(err, 'files.get');
  }

  if (!data.id || data.trashed || !data.parents?.includes(folderId)) throw fileNotFound();
  // Native Google Docs have no size; uploads from this app never are one.
  if (data.size == null || !data.name || !data.mimeType) {
    throw new AppError(400, 'UNSUPPORTED_FILE', 'This kind of file cannot be shared');
  }
  return { id: data.id, name: data.name, mimeType: data.mimeType, sizeBytes: Number(data.size) };
}

/** Google Docs/Sheets/Slides etc. have no bytes of their own and must be exported. */
export const isGoogleNativeType = (mimeType: string) =>
  mimeType.startsWith('application/vnd.google-apps.') && mimeType !== FOLDER_MIME;

export interface SharedFileMeta {
  mimeType: string;
  /** null for native Google types, which have no size. */
  sizeBytes: number | null;
}

/**
 * Current metadata of a shared file, or null if it is gone (404 or trashed). A 401 is
 * rethrown as-is so `withDriveToken` can retry with a fresh token.
 */
export async function getSharedFileMeta(accessToken: string, fileId: string): Promise<SharedFileMeta | null> {
  let data;
  try {
    ({ data } = await driveFor(accessToken).files.get({ fileId, fields: 'id, mimeType, size, trashed' }));
  } catch (err) {
    const status = googleErrorStatus(err);
    if (status === 404) return null;
    if (status === 401) throw err;
    throw driveUnavailable(err, 'files.get (receive)');
  }
  if (!data.id || data.trashed || !data.mimeType) return null;
  return { mimeType: data.mimeType, sizeBytes: data.size == null ? null : Number(data.size) };
}

/**
 * Opens a shared file's bytes as a stream: `files.get(alt=media)`, or `files.export` to PDF for
 * native Google types. Resolves once Drive has answered, so errors arrive before any byte is sent.
 * Returns null if the file is gone (404); a 401 is rethrown for `withDriveToken`.
 */
export async function openSharedFileStream(
  accessToken: string,
  fileId: string,
  exportAsPdf: boolean,
): Promise<NodeJS.ReadableStream | null> {
  const files = driveFor(accessToken).files;
  try {
    const res = exportAsPdf
      ? await files.export({ fileId, mimeType: 'application/pdf' }, { responseType: 'stream' })
      : await files.get({ fileId, alt: 'media' }, { responseType: 'stream' });
    return res.data as unknown as NodeJS.ReadableStream;
  } catch (err) {
    const status = googleErrorStatus(err);
    if (status === 404) return null;
    if (status === 401) throw err;
    throw driveUnavailable(err, exportAsPdf ? 'files.export' : 'files.get (media)');
  }
}

/**
 * Deletes a shared file. A 404 counts as already deleted, so this is safe to repeat.
 * A 401 is rethrown for `withDriveToken`; anything else becomes a 502.
 */
export async function deleteDriveFile(accessToken: string, fileId: string): Promise<void> {
  try {
    await driveFor(accessToken).files.delete({ fileId });
  } catch (err) {
    const status = googleErrorStatus(err);
    if (status === 404) return;
    if (status === 401) throw err;
    throw driveUnavailable(err, 'files.delete');
  }
}

/** Deletes a file, ignoring every error (used for best-effort cleanup only). */
export async function deleteDriveFileQuietly(accessToken: string, fileId: string): Promise<void> {
  await driveFor(accessToken)
    .files.delete({ fileId })
    .catch(() => {});
}

/**
 * Token + folder for a direct browser upload. The folder is re-verified (and recreated if the
 * user deleted it), so an upload never targets a folder that's gone.
 */
export async function getUploadTarget(userId: string): Promise<{ accessToken: string; folderId: string }> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { driveConnected: true, driveFolderId: true },
  });
  if (!user?.driveConnected) throw driveNotConnected();

  const target = await withDriveToken(userId, async (accessToken) => ({
    accessToken,
    folderId: await ensureAppFolder(accessToken, user.driveFolderId).catch((err: unknown) => {
      if (err instanceof AppError || googleErrorStatus(err) === 401) throw err;
      throw driveUnavailable(err, 'app folder check');
    }),
  }));

  if (target.folderId !== user.driveFolderId) {
    await prisma.user.update({ where: { id: userId }, data: { driveFolderId: target.folderId } });
  }
  return target;
}

/** `now + DRIVE_REFRESH_TOKEN_TTL_DAYS`, or null when unset (production mode: no known expiry). */
export function driveTokenExpiry(now = new Date()): Date | null {
  const days = env.DRIVE_REFRESH_TOKEN_TTL_DAYS;
  return days ? new Date(now.getTime() + days * DAY_MS) : null;
}

/** Best-effort revoke, used when a grant has to be thrown away. */
async function revokeQuietly(token: string | null) {
  if (!token) return;
  await revokeGoogleToken(token).catch(() => {});
}

/**
 * Stores a Drive grant for the signed-in user: checks it's the same Google account and that
 * drive.file was granted, encrypts the refresh token, and creates/verifies the app folder.
 */
export async function connectDrive(userId: string, grant: DriveGrant): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { googleSub: true, driveFolderId: true },
  });
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Please sign in');

  if (grant.sub !== user.googleSub) {
    await revokeQuietly(grant.refreshToken ?? grant.accessToken);
    throw new AppError(403, 'DRIVE_ACCOUNT_MISMATCH', 'Connect the same Google account you signed in with');
  }
  if (!grant.scopes.includes(DRIVE_FILE_SCOPE)) {
    await revokeQuietly(grant.refreshToken ?? grant.accessToken);
    throw new AppError(403, 'DRIVE_SCOPE_MISSING', 'Allow access to Google Drive files to share files');
  }
  if (!grant.refreshToken) {
    throw new AppError(502, 'NO_REFRESH_TOKEN', 'Google did not return a refresh token. Please try again.');
  }

  const folderId = await ensureAppFolder(grant.accessToken, user.driveFolderId);
  const now = new Date();

  await prisma.user.update({
    where: { id: userId },
    data: {
      driveConnected: true,
      driveRefreshTokenEnc: encrypt(grant.refreshToken),
      driveFolderId: folderId,
      driveConnectedAt: now,
      driveTokenExpiresAt: driveTokenExpiry(now),
    },
  });
  await cacheAccessToken(userId, grant.accessToken, grant.expiresInSeconds);
}

/** Revokes the token at Google (errors ignored: it may already be dead) and forgets it. */
export async function disconnectDrive(userId: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { driveRefreshTokenEnc: true },
  });
  if (user?.driveRefreshTokenEnc) {
    let refreshToken: string | null = null;
    try {
      refreshToken = decrypt(user.driveRefreshTokenEnc);
    } catch {
      // Undecryptable (e.g. key rotated): nothing to revoke, just clear it.
    }
    await revokeQuietly(refreshToken);
  }

  await prisma.user.update({
    where: { id: userId },
    // The folder id is kept: the folder stays in the user's Drive and is re-verified on reconnect.
    data: { driveConnected: false, driveRefreshTokenEnc: null, driveTokenExpiresAt: null },
  });
  await clearCachedAccessToken(userId);
}
