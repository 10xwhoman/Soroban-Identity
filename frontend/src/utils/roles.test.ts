import { describe, it, expect } from 'vitest';
import { roleFromToken, isAdmin, roleForAddress, adminAddresses } from './roles';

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

describe('roleForAddress (#1456)', () => {
  it('returns admin only for a listed wallet', () => {
    const admins = new Set(['GADMIN']);
    expect(roleForAddress('GADMIN', admins)).toBe('admin');
    expect(roleForAddress('GOTHER', admins)).toBe('user');
  });

  it('treats a disconnected wallet as user', () => {
    expect(roleForAddress(null, new Set(['GADMIN']))).toBe('user');
  });

  it('parses VITE_ADMIN_ADDRESSES, ignoring blanks and spaces', () => {
    expect([...adminAddresses(' GA1 , ,GA2 ')]).toEqual(['GA1', 'GA2']);
    expect(adminAddresses(undefined).size).toBe(0);
  });
});
