/**
 * Haptic feedback for wallet signing events (#1552).
 *
 * Uses the Vibration API (`navigator.vibrate`). Supported on Android Chrome;
 * iOS Safari does not implement `navigator.vibrate`, so haptics are silently
 * skipped there (and on desktop browsers without the API). Calls never throw.
 *
 * The user can turn haptics off; the preference is persisted in localStorage.
 */

export const HAPTICS_STORAGE_KEY = 'soroban_identity_haptics_enabled';

/** Short 50ms pulse for a successful signing/submission. */
export const HAPTIC_SUCCESS_PATTERN: number[] = [50];
/** Double pulse (50ms on, 100ms off, 50ms on) for a failure. */
export const HAPTIC_FAILURE_PATTERN: number[] = [50, 100, 50];

export function isHapticsSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';
}

export function isHapticsEnabled(): boolean {
  try {
    return localStorage.getItem(HAPTICS_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function setHapticsEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(HAPTICS_STORAGE_KEY, String(enabled));
  } catch {
    // localStorage unavailable (private mode / SSR) — preference not persisted.
  }
}

function vibrate(pattern: number[]): boolean {
  if (!isHapticsEnabled() || !isHapticsSupported()) return false;
  try {
    return navigator.vibrate(pattern);
  } catch {
    return false;
  }
}

export function hapticSuccess(): boolean {
  return vibrate(HAPTIC_SUCCESS_PATTERN);
}

export function hapticFailure(): boolean {
  return vibrate(HAPTIC_FAILURE_PATTERN);
}
