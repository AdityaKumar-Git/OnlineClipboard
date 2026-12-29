import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import CopyButton from '../components/CopyButton.tsx';
import { formatDuration, useCountdown } from '../hooks/useCountdown.ts';
import { ApiError } from '../lib/api.ts';
import {
  PIN_LENGTH,
  cleanPinInput,
  downloadUrl,
  formatBytes,
  receiveShare,
  type ReceivedShare,
} from '../lib/shares.ts';

/** Server messages for these are written for receivers; anything else gets a generic line. */
function receiveErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 404) return 'That PIN is wrong or has expired.';
    if (err.status === 410) return 'This file is no longer available. The sender may have deleted it.';
    if (err.status === 409 || err.status === 429) return err.message.replace(/\.?$/, '.');
  }
  return 'Something went wrong. Please try again.';
}

/** Starts a browser download without leaving the page (the server sends `attachment`). */
function startDownload(url: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.append(a);
  a.click();
  a.remove();
}

/** Counts down to the PIN's expiry, then tells the page to drop the shared content. */
function ExpiryNote({ expiresAt, onExpire }: { expiresAt: string; onExpire: () => void }) {
  const secondsLeft = useCountdown(expiresAt);

  useEffect(() => {
    if (secondsLeft === 0) onExpire();
  }, [secondsLeft, onExpire]);

  return (
    <p className="small muted" role="timer" aria-live="off">
      Disappears from this page in {formatDuration(secondsLeft)}
    </p>
  );
}

export default function Receive() {
  const [params] = useSearchParams();
  const [pin, setPin] = useState(() => cleanPinInput(params.get('pin') ?? ''));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ReceivedShare | null>(null);
  const [openedPin, setOpenedPin] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [preparing, setPreparing] = useState(false);

  const complete = pin.length === PIN_LENGTH;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!complete || loading) return;
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const share = await receiveShare(pin);
      setResult(share);
      setExpiresAt(new Date(Date.now() + share.expiresInSeconds * 1000).toISOString());
      setOpenedPin(pin);
    } catch (err) {
      setError(receiveErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  function handleExpired() {
    setResult(null);
    setError('This PIN has expired, so the shared content is no longer shown.');
  }

  /** Re-checks the PIN first, so an expired PIN or deleted file shows a message, not a raw error page. */
  async function handleDownload() {
    if (preparing) return;
    setPreparing(true);
    setError(null);
    try {
      await receiveShare(openedPin);
      startDownload(downloadUrl(openedPin));
    } catch (err) {
      setError(receiveErrorMessage(err));
      setResult(null);
    } finally {
      setPreparing(false);
    }
  }

  return (
    <section>
      <h1>Receive</h1>
      <form className="stack" onSubmit={handleSubmit}>
        <label className="field">
          <span className="field-label">PIN</span>
          <input
            className="pin-input"
            value={pin}
            onChange={(e) => setPin(cleanPinInput(e.target.value))}
            placeholder="ABC234"
            inputMode="text"
            autoComplete="one-time-code"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={PIN_LENGTH + 4}
            aria-describedby="pin-help"
            autoFocus
          />
          <span id="pin-help" className="small muted">
            6 characters from the sending device. No sign-in needed.
          </span>
        </label>
        <div>
          <button type="submit" className="button button-primary" disabled={!complete || loading}>
            {loading ? 'Opening…' : 'Open'}
          </button>
        </div>
      </form>

      {error && (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}

      {result?.kind === 'text' && (
        <div className="card stack">
          <div className="row">
            <span className="field-label">Shared text</span>
            <CopyButton text={result.text} />
          </div>
          <pre className="received-text">{result.text}</pre>
          <ExpiryNote expiresAt={expiresAt} onExpire={handleExpired} />
        </div>
      )}

      {result?.kind === 'file' && (
        <div className="card stack">
          <span className="field-label">Shared file</span>
          <div className="file-card">
            <strong className="file-name">{result.fileName}</strong>
            <span className="small muted">
              {result.sizeBytes === null ? 'Google file, downloads as PDF' : formatBytes(result.sizeBytes)}
            </span>
          </div>
          <div>
            <button
              type="button"
              className="button button-primary"
              onClick={handleDownload}
              disabled={preparing}
            >
              {preparing ? 'Starting download…' : 'Download'}
            </button>
          </div>
          <ExpiryNote expiresAt={expiresAt} onExpire={handleExpired} />
          <p className="small muted">
            No sign-in needed. On a shared computer, delete the file from Downloads when you're done.
          </p>
        </div>
      )}
    </section>
  );
}
