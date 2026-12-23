/** Edge length, in pixels, of the stored low-resolution placeholder (issue #1550). */
export const AVATAR_PLACEHOLDER_PX = 16;

/** Upper bound on the stored placeholder. Metadata is on-chain, so keep it small. */
export const MAX_AVATAR_PLACEHOLDER_CHARS = 4096;

/**
 * Build a tiny JPEG data URL from an image file, to show while the full image loads.
 * Returns null when the browser cannot decode the image or canvas is unavailable, so an
 * upload never fails because of the placeholder.
 */
export async function buildAvatarPlaceholder(file: Blob): Promise<string | null> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null;
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = AVATAR_PLACEHOLDER_PX;
    canvas.height = AVATAR_PLACEHOLDER_PX;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, AVATAR_PLACEHOLDER_PX, AVATAR_PLACEHOLDER_PX);
    bitmap.close?.();
    const url = canvas.toDataURL('image/jpeg', 0.6);
    return url.length <= MAX_AVATAR_PLACEHOLDER_CHARS ? url : null;
  } catch {
    return null;
  }
}

/**
 * DID metadata after a new avatar is linked: keeps the other fields, sets `avatar`, and
 * sets or removes `avatarPlaceholder` so a stale placeholder never outlives its image.
 */
export function avatarMetadata(
  metadata: Record<string, unknown> | null | undefined,
  cid: string,
  placeholder: string | null,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(metadata ?? {}), avatar: `ipfs://${cid}` };
  if (placeholder) next.avatarPlaceholder = placeholder;
  else delete next.avatarPlaceholder;
  return next;
}
