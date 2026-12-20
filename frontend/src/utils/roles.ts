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
