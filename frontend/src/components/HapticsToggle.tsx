import { useState } from 'react';
import { isHapticsEnabled, isHapticsSupported, setHapticsEnabled, hapticSuccess } from '../utils/haptics';

/**
 * Settings toggle for wallet haptic feedback (#1552). Persisted in
 * localStorage. Shows a note when the browser lacks the Vibration API
 * (desktop, iOS Safari).
 */
export default function HapticsToggle() {
  const [enabled, setEnabled] = useState(isHapticsEnabled);
  const supported = isHapticsSupported();

  const onChange = (next: boolean) => {
    setEnabled(next);
    setHapticsEnabled(next);
    if (next) hapticSuccess();
  };

  return (
    <div className="setting-row" style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
      <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => onChange(e.target.checked)}
          aria-describedby="haptics-help"
        />
        Haptic feedback on wallet signing
      </label>
      <small id="haptics-help" style={{ color: 'var(--text-muted)' }}>
        {supported
          ? 'Vibrates briefly when a transaction is signed, twice when it fails.'
          : 'Not supported by this browser (e.g. desktop or iOS Safari, which blocks the Vibration API).'}
      </small>
    </div>
  );
}
