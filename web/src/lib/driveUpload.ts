/**
 * Browser → Google Drive resumable upload (the file never passes through our server).
 * https://developers.google.com/drive/api/guides/manage-uploads#resumable
 */

const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id';
const MAX_RESUMES = 4;

export type UploadErrorCode = 'QUOTA' | 'AUTH' | 'NETWORK' | 'ABORTED' | 'FAILED';

export class UploadError extends Error {
  constructor(
    public readonly code: UploadErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'UploadError';
  }
}

export interface UploadTarget {
  accessToken: string;
  folderId: string;
}

export interface UploadProgress {
  loaded: number;
  total: number;
}

interface GoogleErrorJson {
  error?: { code?: number; message?: string; errors?: { reason?: string }[] };
}

function errorFromGoogle(status: number, bodyText: string): UploadError {
  let reason: string | undefined;
  try {
    reason = (JSON.parse(bodyText) as GoogleErrorJson).error?.errors?.[0]?.reason;
  } catch {
    // Not JSON: fall through to the status.
  }
  if (reason === 'storageQuotaExceeded' || reason === 'quotaExceeded') {
    return new UploadError('QUOTA', 'Your Google Drive is full. Free up some space and try again.');
  }
  if (status === 401 || status === 403) {
    return new UploadError('AUTH', 'Google Drive refused the upload. Please reconnect Google Drive.');
  }
  return new UploadError('FAILED', `Upload to Google Drive failed (${status}). Please try again.`);
}

/** Step 1: open an upload session. Drive answers with its URL in the Location header. */
async function startSession(file: File, target: UploadTarget, signal?: AbortSignal): Promise<string> {
  let res: Response;
  try {
    res = await fetch(UPLOAD_URL, {
      method: 'POST',
      signal,
      headers: {
        Authorization: `Bearer ${target.accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': file.type || 'application/octet-stream',
        'X-Upload-Content-Length': String(file.size),
      },
      body: JSON.stringify({
        // A unique Drive name; the server shows only the original part.
        name: `${crypto.randomUUID()}-${file.name}`,
        parents: [target.folderId],
        ...(file.type ? { mimeType: file.type } : {}),
      }),
    });
  } catch {
    if (signal?.aborted) throw new UploadError('ABORTED', 'Upload cancelled');
    throw new UploadError('NETWORK', 'Could not reach Google Drive. Check your connection and try again.');
  }
  if (!res.ok) throw errorFromGoogle(res.status, await res.text());
  const location = res.headers.get('Location');
  if (!location) throw new UploadError('FAILED', 'Google Drive did not start the upload. Please try again.');
  return location;
}

type PutResult =
  | { done: true; fileId: string }
  | { done: false; nextOffset: number } // 308: Drive has bytes [0, nextOffset)
  | { retry: true }; // network drop or 5xx: ask Drive where it got to

/** One PUT to the session URL. With no `from`, it only asks Drive how much it has. */
function put(
  sessionUrl: string,
  file: File,
  from: number | null,
  onProgress: (p: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<PutResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', sessionUrl);
    const onAbort = () => xhr.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => signal?.removeEventListener('abort', onAbort);

    if (from === null) {
      xhr.setRequestHeader('Content-Range', `bytes */${file.size}`);
    } else if (file.size > 0) {
      xhr.setRequestHeader('Content-Range', `bytes ${from}-${file.size - 1}/${file.size}`);
      xhr.upload.onprogress = (e) => onProgress({ loaded: from + e.loaded, total: file.size });
    }

    xhr.onload = () => {
      cleanup();
      if (xhr.status === 200 || xhr.status === 201) {
        try {
          const id = (JSON.parse(xhr.responseText) as { id?: string }).id;
          if (id) return resolve({ done: true, fileId: id });
        } catch {
          // fall through
        }
        return reject(new UploadError('FAILED', 'Google Drive did not return the file. Please try again.'));
      }
      if (xhr.status === 308) {
        // "Range: bytes=0-N" means Drive has bytes 0..N. No header means nothing yet.
        const range = xhr.getResponseHeader('Range');
        const last = range ? Number(range.split('-')[1]) : -1;
        return resolve({ done: false, nextOffset: Number.isFinite(last) ? last + 1 : 0 });
      }
      if (xhr.status >= 500) return resolve({ retry: true });
      reject(errorFromGoogle(xhr.status, xhr.responseText));
    };
    xhr.onerror = () => {
      cleanup();
      resolve({ retry: true });
    };
    xhr.onabort = () => {
      cleanup();
      reject(new UploadError('ABORTED', 'Upload cancelled'));
    };

    xhr.send(from === null ? null : file.slice(from));
  });
}

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new UploadError('ABORTED', 'Upload cancelled'));
      },
      { once: true },
    );
  });

/**
 * Uploads `file` into the app folder and returns its Drive file id. A dropped connection or a
 * Drive 5xx is resumed from the last byte Drive confirmed (up to MAX_RESUMES times).
 */
export async function uploadToDrive(
  file: File,
  target: UploadTarget,
  onProgress: (p: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<string> {
  const sessionUrl = await startSession(file, target, signal);
  onProgress({ loaded: 0, total: file.size });

  let offset = 0;
  let resumes = 0;
  for (;;) {
    const result = await put(sessionUrl, file, offset, onProgress, signal);
    if ('done' in result && result.done) {
      onProgress({ loaded: file.size, total: file.size });
      return result.fileId;
    }
    // Drive kept part of the body (e.g. a proxy cut it short): send the rest. No progress
    // at all counts as an interruption, so this can't loop forever.
    if ('nextOffset' in result && result.nextOffset > offset) {
      offset = result.nextOffset;
      continue;
    }

    // Interrupted: back off, then ask Drive how far it got and carry on from there.
    if (++resumes > MAX_RESUMES) {
      throw new UploadError('NETWORK', 'The upload kept getting interrupted. Please try again.');
    }
    await wait(1000 * 2 ** (resumes - 1), signal);
    const status = await put(sessionUrl, file, null, onProgress, signal);
    if ('done' in status && status.done) return status.fileId;
    if ('nextOffset' in status) offset = status.nextOffset;
    onProgress({ loaded: offset, total: file.size });
  }
}
