import { formatDuration, useCountdown } from '../hooks/useCountdown.ts';
import type { CreatedShare, ShareKind, ShareMode } from '../lib/shares.ts';
import CopyButton from './CopyButton.tsx';

const AFTER_EXPIRY: Record<ShareKind, Record<ShareMode, string>> = {
  text: {
    TEMP: 'The text is deleted after the PIN expires.',
    HISTORY: 'The text stays in your history after the PIN expires.',
  },
  file: {
    TEMP: 'The file is deleted from your Google Drive after the PIN expires.',
    HISTORY: 'The file stays in your Google Drive and your history after the PIN expires.',
  },
};

export default function PinCard({
  share,
  mode,
  kind,
}: {
  share: CreatedShare;
  mode: ShareMode;
  kind: ShareKind;
}) {
  const secondsLeft = useCountdown(share.pinExpiresAt);
  const expired = secondsLeft === 0;
  const receiveUrl = `${window.location.origin}/receive`;

  return (
    <div className={`card pin-card${expired ? ' pin-card-expired' : ''}`}>
      <p className="muted">Your PIN</p>
      <p className="pin" aria-label={`PIN ${share.pin.split('').join(' ')}`}>
        {share.pin}
      </p>
      <p className="pin-timer" role="timer" aria-live="off">
        {expired ? 'PIN expired' : `Expires in ${formatDuration(secondsLeft)}`}
      </p>
      {!expired && <CopyButton text={share.pin} label="Copy PIN" />}
      <p className="muted small">
        On the other device, open <strong>{receiveUrl}</strong> and enter this PIN.
        <br />
        {AFTER_EXPIRY[kind][mode]}
      </p>
    </div>
  );
}
