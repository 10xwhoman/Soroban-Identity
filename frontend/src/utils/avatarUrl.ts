/**
 * Full-resolution avatar URL for a stored IPFS CID (#1550).
 * The gateway comes from `VITE_IPFS_GATEWAY` (trailing slash optional), defaulting to ipfs.io.
 */
export const DEFAULT_IPFS_GATEWAY = 'https://ipfs.io/ipfs/';

export function avatarGatewayUrl(
  cid: string | null | undefined,
  gateway: string | undefined = import.meta.env.VITE_IPFS_GATEWAY,
): string | null {
  const id = cid?.trim().replace(/^ipfs:\/\//, '');
  if (!id) return null;
  const base = (gateway?.trim() || DEFAULT_IPFS_GATEWAY).replace(/\/+$/, '');
  return `${base}/${id}`;
}
