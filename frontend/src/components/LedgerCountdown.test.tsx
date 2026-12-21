import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import type { Credential } from "../../../sdk/src/types";
import LedgerCountdown from "./LedgerCountdown";
import { __setLatestLedgerFetcher } from "../hooks/useLatestLedger";

const cred = (extra: Partial<Credential> & { expiryLedger?: number }) =>
  ({ id: "c1", expiresAt: 0, revoked: false, ...extra }) as Credential;

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("LedgerCountdown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    __setLatestLedgerFetcher(null);
    vi.useRealTimers();
  });

  it("renders nothing for a credential without expiry", () => {
    __setLatestLedgerFetcher(async () => 1000);
    const { container } = render(<LedgerCountdown credential={cred({})} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows a syncing state until the first ledger arrives", () => {
    __setLatestLedgerFetcher(() => new Promise(() => {}));
    render(<LedgerCountdown credential={cred({ expiryLedger: 2000 })} />);
    expect(screen.getByTestId("ledger-countdown")).toHaveTextContent("Syncing ledger…");
  });

  it("counts down live as ledgers close", async () => {
    __setLatestLedgerFetcher(async () => 1000);
    render(<LedgerCountdown credential={cred({ expiryLedger: 2000 })} />);
    await flush();
    expect(screen.getByTestId("ledger-countdown")).toHaveTextContent("1,000 ledgers left");

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByTestId("ledger-countdown")).toHaveTextContent("998 ledgers left");
  });

  it("flags the countdown as urgent near expiry and as expired at zero", async () => {
    __setLatestLedgerFetcher(async () => 1000);
    const { rerender } = render(<LedgerCountdown credential={cred({ expiryLedger: 1001 })} />);
    await flush();
    const el = screen.getByTestId("ledger-countdown");
    expect(el).toHaveTextContent("1 ledger left");
    expect(el.className).toContain("ledger-countdown--urgent");

    rerender(<LedgerCountdown credential={cred({ expiryLedger: 900 })} />);
    expect(screen.getByTestId("ledger-countdown")).toHaveTextContent("Expired");
  });

  it("reports when the ledger cannot be fetched", async () => {
    __setLatestLedgerFetcher(async () => {
      throw new Error("rpc down");
    });
    render(<LedgerCountdown credential={cred({ expiryLedger: 2000 })} />);
    await flush();
    expect(screen.getByTestId("ledger-countdown")).toHaveTextContent("Ledger unavailable");
  });
});
