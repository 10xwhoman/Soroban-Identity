import { describe, it, expect } from 'vitest';
import { roleFromToken, isAdmin } from './roles';

function jwt(payload: object): string {
  const enc = (o: object) => globalThis.btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${enc({ alg: 'none' })}.${enc(payload)}.sig`;
}

describe('roles (#1456)', () => {
  it('reads an admin role from the token', () => {
    expect(roleFromToken(jwt({ role: 'admin' }))).toBe('admin');
    expect(isAdmin(roleFromToken(jwt({ role: 'admin' })))).toBe(true);
  });

  it('reads a user role and treats unknown roles as no role', () => {
    expect(roleFromToken(jwt({ role: 'user' }))).toBe('user');
    expect(roleFromToken(jwt({ role: 'superuser' }))).toBeNull();
    expect(isAdmin(roleFromToken(jwt({ role: 'user' })))).toBe(false);
  });

  it('returns null for missing, malformed or unreadable tokens', () => {
    expect(roleFromToken(null)).toBeNull();
    expect(roleFromToken('not-a-jwt')).toBeNull();
    expect(roleFromToken('a.%%%.c')).toBeNull();
    expect(roleFromToken(jwt({}))).toBeNull();
  });

  it('never treats a missing role as admin', () => {
    expect(isAdmin(null)).toBe(false);
    expect(isAdmin(undefined)).toBe(false);
  });
});
