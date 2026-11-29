import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import PinCard from '../components/PinCard.tsx';
import { useAuth } from '../auth/useAuth.ts';
import { ApiError } from '../lib/api.ts';
import { UploadError, uploadToDrive, type UploadProgress } from '../lib/driveUpload.ts';
import {
  DEFAULT_TTL_MINUTES,
  MAX_FILE_BYTES,
  MAX_TEXT_BYTES,
  TTL_OPTIONS_MINUTES,
  createFileShare,
  createTextShare,
  formatBytes,
  getUploadTarget,
  textByteLength,
  type CreatedShare,
  type ShareKind,
  type ShareMode,
} from '../lib/shares.ts';

/** Messages for `/?drive_error=<code>`, set by the Drive-connect callback. */
const DRIVE_ERRORS: Record<string, string> = {
  access_denied: 'Google Drive was not connected because access was declined.',
  state_mismatch: 'That connect attempt expired. Please try again.',
  drive_scope_missing:
    'Google Drive was not connected: tick the box that allows access to Google Drive files, then try again.',
  drive_account_mismatch: 'Connect the same Google account you signed in with.',
  drive_api_disabled: 'Google Drive is not enabled for this app yet. Please contact the app owner.',
  no_refresh_token: 'Google did not finish connecting Drive. Please try again.',
};

type Notice = { kind: 'ok' | 'error'; text: string } | null;

function noticeFromParams(params: URLSearchParams): Notice {
  if (params.get('drive') === 'connected') return { kind: 'ok', text: 'Google Drive is connected.' };
  const code = params.get('drive_error');
  if (code) {
    return { kind: 'error', text: DRIVE_ERRORS[code] ?? 'Could not connect Google Drive. Please try again.' };
  }
  return null;
}

function messageFor(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.status === 401) return 'Your session has ended. Please sign in again.';
  if (err instanceof ApiError && err.status < 500) return err.message;
  if (err instanceof ApiError && err.code === 'GOOGLE_UNAVAILABLE') return err.message;
  if (err instanceof UploadError) return err.message;
  return fallback;
}

export default function Send() {
  const { user, refresh } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  // Read once: the params are stripped from the URL right after.
  const [notice, setNotice] = useState<Notice>(() => noticeFromParams(searchParams));
  const [kind, setKind] = useState<ShareKind>(() =>
    searchParams.has('drive') || searchParams.has('drive_error') ? 'file' : 'text',
  );
  const [mode, setMode] = useState<ShareMode>('TEMP');
  const [ttlMinutes, setTtlMinutes] = useState(DEFAULT_TTL_MINUTES);
  const [created, setCreated] = useState<{ share: CreatedShare; mode: ShareMode; kind: ShareKind } | null>(
    null,
  );

  useEffect(() => {
    if (!searchParams.has('drive') && !searchParams.has('drive_error')) return;
    // Back from the Drive consent screen: pick up the new connection status.
    if (searchParams.get('drive') === 'connected') void refresh();
    setSearchParams({}, { replace: true });
  }, [searchParams, setSearchParams, refresh]);

  if (created) {
    return (
      <section>
        <h1>Share created</h1>
        <PinCard key={created.share.id} share={created.share} mode={created.mode} kind={created.kind} />
        <button type="button" className="button" onClick={() => setCreated(null)}>
          Share something else
        </button>
      </section>
    );
  }

  const options = { mode, ttlMinutes };
  const onCreated = (share: CreatedShare) => {
    setNotice(null);
    setCreated({ share, mode, kind });
  };

  return (
    <section>
      <h1>Send</h1>

      <div className="tabs" role="tablist" aria-label="What to share">
        {(['text', 'file'] as const).map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={kind === k}
            className={`tab${kind === k ? ' tab-active' : ''}`}
            onClick={() => setKind(k)}
          >
            {k === 'text' ? 'Text' : 'File'}
          </button>
        ))}
      </div>

      {notice && (
        <p className={`alert ${notice.kind === 'ok' ? 'alert-ok' : 'alert-error'}`} role="status">
          {notice.text}
        </p>
      )}

      {kind === 'text' ? (
        <TextForm options={options} onCreated={onCreated}>
          <ShareOptions mode={mode} setMode={setMode} ttlMinutes={ttlMinutes} setTtlMinutes={setTtlMinutes} />
        </TextForm>
      ) : user?.drive.connected ? (
        <FileForm options={options} onCreated={onCreated} onDriveLost={refresh}>
          <ShareOptions mode={mode} setMode={setMode} ttlMinutes={ttlMinutes} setTtlMinutes={setTtlMinutes} />
        </FileForm>
      ) : (
        <ConnectDrive />
      )}
    </section>
  );
}

interface FormProps {
  options: { mode: ShareMode; ttlMinutes: number };
  onCreated: (share: CreatedShare) => void;
  children: ReactNode;
}

function TextForm({ options, onCreated, children }: FormProps) {
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const bytes = textByteLength(text);
  const tooLarge = bytes > MAX_TEXT_BYTES;
  const empty = text.trim().length === 0;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (empty || tooLarge || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      onCreated(await createTextShare({ text, ...options }));
    } catch (err) {
      setError(messageFor(err, 'Could not create a PIN. Please try again.'));
      setSubmitting(false);
    }
  }

  return (
    <form className="stack" onSubmit={handleSubmit}>
      <label className="field">
        <span className="field-label">Text</span>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={8}
          placeholder="Paste or type the text to share"
          aria-describedby="text-size"
          aria-invalid={tooLarge}
          autoFocus
        />
        <span id="text-size" className={`small ${tooLarge ? 'text-error' : 'muted'}`}>
          {formatBytes(bytes)} / {formatBytes(MAX_TEXT_BYTES)}
          {tooLarge && ' (too large)'}
        </span>
      </label>

      {children}

      {error && (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}

      <div>
        <button type="submit" className="button button-primary" disabled={empty || tooLarge || submitting}>
          {submitting ? 'Creating PIN…' : 'Create PIN'}
        </button>
      </div>
    </form>
  );
}

function fileProblem(file: File | null): string | null {
  if (!file) return null;
  if (file.size === 0) return 'This file is empty.';
  if (file.size > MAX_FILE_BYTES) return `Files must be at most ${formatBytes(MAX_FILE_BYTES)}.`;
  return null;
}

type Phase = 'idle' | 'uploading' | 'saving';

function FileForm({
  options,
  onCreated,
  onDriveLost,
  children,
}: FormProps & { onDriveLost: () => Promise<void> }) {
  const [file, setFile] = useState<File | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Leaving the page cancels an upload in progress.
  useEffect(() => () => abortRef.current?.abort(), []);

  const problem = fileProblem(file);
  const busy = phase !== 'idle';

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!file || problem || busy) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setError(null);
    setProgress({ loaded: 0, total: file.size });
    setPhase('uploading');

    try {
      const target = await getUploadTarget();
      const driveFileId = await uploadToDrive(file, target, setProgress, controller.signal);
      setPhase('saving');
      onCreated(await createFileShare({ driveFileId, ...options }));
      return;
    } catch (err) {
      if (err instanceof UploadError && err.code === 'ABORTED') {
        setError(null);
      } else {
        const driveLost =
          (err instanceof ApiError && err.code === 'DRIVE_NOT_CONNECTED') ||
          (err instanceof UploadError && err.code === 'AUTH');
        setError(messageFor(err, 'Could not share the file. Please try again.'));
        // Shows the "Connect Google Drive" prompt if the connection is gone.
        if (driveLost) await onDriveLost();
      }
    } finally {
      abortRef.current = null;
    }
    setPhase('idle');
    setProgress(null);
  }

  const percent = progress && progress.total > 0 ? Math.round((progress.loaded / progress.total) * 100) : 0;

  return (
    <form className="stack" onSubmit={handleSubmit}>
      <label className="field">
        <span className="field-label">File</span>
        <input
          type="file"
          disabled={busy}
          aria-describedby="file-info"
          aria-invalid={problem !== null}
          onChange={(e) => {
            setFile(e.target.files?.[0] ?? null);
            setError(null);
          }}
        />
        <span id="file-info" className={`small ${problem ? 'text-error' : 'muted'}`}>
          {problem ??
            (file
              ? `${formatBytes(file.size)} · uploaded to the Online Clipboard folder in your Google Drive`
              : `Up to ${formatBytes(MAX_FILE_BYTES)}. Stored in your own Google Drive.`)}
        </span>
      </label>

      {children}

      {phase === 'uploading' && progress && (
        <div className="field">
          <progress
            className="progress"
            max={progress.total}
            value={progress.loaded}
            aria-label="Upload progress"
          />
          <span className="small muted" aria-live="polite">
            Uploading… {percent}% ({formatBytes(progress.loaded)} of {formatBytes(progress.total)})
          </span>
        </div>
      )}

      {error && (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}

      <div className="actions">
        <button type="submit" className="button button-primary" disabled={!file || problem !== null || busy}>
          {phase === 'uploading'
            ? 'Uploading…'
            : phase === 'saving'
              ? 'Creating PIN…'
              : 'Upload and create PIN'}
        </button>
        {phase === 'uploading' && (
          <button type="button" className="button" onClick={() => abortRef.current?.abort()}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

function ConnectDrive() {
  return (
    <div className="card stack">
      <p>
        <strong>Connect Google Drive to share files.</strong>
      </p>
      <p className="muted small">
        Files are stored in an <strong>Online Clipboard</strong> folder in your own Google Drive. This app can
        only see the files it creates there, nothing else in your Drive.
      </p>
      <div>
        <a className="button button-primary" href="/auth/google/drive">
          Connect Google Drive
        </a>
      </div>
    </div>
  );
}

function ShareOptions({
  mode,
  setMode,
  ttlMinutes,
  setTtlMinutes,
}: {
  mode: ShareMode;
  setMode: (m: ShareMode) => void;
  ttlMinutes: number;
  setTtlMinutes: (m: number) => void;
}) {
  return (
    <>
      <fieldset className="field">
        <legend className="field-label">After the PIN expires</legend>
        <label className="radio">
          <input type="radio" name="mode" checked={mode === 'TEMP'} onChange={() => setMode('TEMP')} />
          Delete it (temporary)
        </label>
        <label className="radio">
          <input type="radio" name="mode" checked={mode === 'HISTORY'} onChange={() => setMode('HISTORY')} />
          Keep it in my history
        </label>
      </fieldset>

      <label className="field">
        <span className="field-label">PIN valid for</span>
        <select value={ttlMinutes} onChange={(e) => setTtlMinutes(Number(e.target.value))}>
          {TTL_OPTIONS_MINUTES.map((m) => (
            <option key={m} value={m}>
              {m} {m === 1 ? 'minute' : 'minutes'}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}
