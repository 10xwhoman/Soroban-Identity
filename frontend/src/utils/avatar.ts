/**
 * Avatar helpers (#1550).
 *
 * The fallback avatar is an initials badge whose colour comes from the DID string, so a
 * given identity always gets the same colour.
 */
export const AVATAR_FALLBACK_TIMEOUT_MS = 5_000;
export const AVATAR_FADE_MS = 300;

/** Last segment of a DID, for example "did:stellar:GABC" -> "GABC". */
export function didLocalPart(did: string): string {
  const parts = did.split(':').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : did;
}

export function initialsFromDid(did: string): string {
  const local = didLocalPart(did).replace(/[^A-Za-z0-9]/g, '');
  return local.slice(0, 2).toUpperCase() || '?';
}

/** Stable hue (0 to 359) from a string (FNV-1a). */
export function avatarHue(did: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < did.length; i++) {
    hash ^= did.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 360;
}
