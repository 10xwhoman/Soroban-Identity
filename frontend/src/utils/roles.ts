/**
 * Role helpers for UI visibility (#1456).
 *
 * The role is read from the JWT `role` claim. Nothing here verifies the token.
 * The server must enforce admin-only actions. Hiding a control is a convenience,
 * not a security boundary.
 */

export type UserRole = 'admin' | 'user';

export function roleFromToken(token: string | null | undefined): UserRole | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = globalThis.atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(json) as { role?: unknown };
    return payload.role === 'admin' || payload.role === 'user' ? payload.role : null;
  } catch {
    return null;
  }
}

export function isAdmin(role: UserRole | null | undefined): boolean {
  return role === 'admin';
}

/**
 * Admin wallets from `VITE_ADMIN_ADDRESSES` (comma-separated G-addresses).
 * The app has no role claim yet, so this list is the role source for UI visibility (#1456).
 * It is a convenience only: the server must still reject admin-only actions from other wallets.
 */
export function adminAddresses(raw: string | undefined = import.meta.env.VITE_ADMIN_ADDRESSES): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((a) => a.trim())
      .filter((a) => a.length > 0),
  );
}

/** Role for a wallet address, from the configured admin list. Disconnected wallets are 'user'. */
export function roleForAddress(address: string | null | undefined, admins: Set<string> = adminAddresses()): UserRole {
  return address && admins.has(address) ? 'admin' : 'user';
}
