import { describe, expect, it } from "vitest";
import type { Credential } from "../../../sdk/src/types";
import {
  estimateCurrentLedger,
  formatLedgerDuration,
  ledgersRemaining,
  resolveExpiryLedger,
} from "./ledgerCountdown";

const base = { expiresAt: 0, revoked: false } as Credential;

describe("ledgerCountdown", () => {
  it("extrapolates the current ledger from elapsed time", () => {
    const snap = { sequence: 1000, observedAt: 0 };
    expect(estimateCurrentLedger(snap, 0)).toBe(1000);
    expect(estimateCurrentLedger(snap, 4_999)).toBe(1000);
    expect(estimateCurrentLedger(snap, 12_000)).toBe(1002);
    expect(estimateCurrentLedger(snap, -5_000)).toBe(1000);
  });

  it("returns null for credentials that never expire", () => {
    expect(resolveExpiryLedger(base, 1000)).toBeNull();
    expect(ledgersRemaining(base, 1000)).toBeNull();
  });

  it("prefers an explicit expiry ledger", () => {
    const cred = { ...base, expiresAt: 9_999_999, expiryLedger: 1500 } as Credential;
    expect(ledgersRemaining(cred, 1200)).toBe(300);
  });

  it("projects a timestamp expiry onto the ledger timeline", () => {
    const cred = { ...base, expiresAt: 1_000 + 3_600 };
    expect(ledgersRemaining(cred, 50, 1_000, 5)).toBe(720);
    expect(ledgersRemaining(cred, 50, 1_000 + 3_601, 5)).toBe(0);
  });

  it("never reports negative ledgers", () => {
    const cred = { ...base, expiryLedger: 100 } as Credential;
    expect(ledgersRemaining(cred, 150)).toBe(0);
  });

  it("formats an approximate duration", () => {
    expect(formatLedgerDuration(0)).toBe("≈ 0s");
    expect(formatLedgerDuration(10)).toBe("≈ 50s");
    expect(formatLedgerDuration(25)).toBe("≈ 2m 05s");
    expect(formatLedgerDuration(1_500)).toBe("≈ 2h 05m");
    expect(formatLedgerDuration(17_280 * 3)).toBe("≈ 3d 00h");
  });
});
