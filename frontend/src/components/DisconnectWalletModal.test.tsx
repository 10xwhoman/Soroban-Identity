import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import WalletButton from "./WalletButton";
import { WalletContext } from "../context/WalletContext";

// Usage reporting is irrelevant here and pulls in the PDF/CSV export stack.
vi.mock("../services/analytics", () => ({ trackEvent: vi.fn() }));

const wallet = {
  connected: true,
  publicKey: "GBTST2LSVJ7RQHAJWUIBVX5XCVX5XCVX5XCVX5XCVX5XCVX5XCVX5XCVX",
  connecting: false,
  reconnecting: false,
  txLoading: false,
  error: null,
  walletType: "freighter",
  connect: vi.fn(),
  disconnect: vi.fn(),
  retry: vi.fn(),
};

const withWallet = (overrides = {}) => (
  <WalletContext.Provider value={{ ...wallet, ...overrides } as never}>
    <WalletButton />
  </WalletContext.Provider>
);

const trigger = () => screen.getByRole("button", { name: /wallet.account/i });
const dialog = () => screen.queryByRole("alertdialog");
const input = () => screen.getByLabelText("Type DISCONNECT to confirm");
const confirmButton = () => screen.getByRole("button", { name: "Disconnect" });

function openModal() {
  fireEvent.click(trigger());
  fireEvent.click(screen.getByRole("menuitem", { name: /disconnect/i }));
}

describe("Wallet disconnect confirmation (#1462)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("opens a focused prompt instead of disconnecting straight away", () => {
    render(withWallet());
    openModal();

    expect(dialog()).toHaveAccessibleName("Disconnect wallet?");
    expect(dialog()).toHaveAccessibleDescription(/GBTS…5?XCVX/);
    expect(input()).toHaveFocus();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(wallet.disconnect).not.toHaveBeenCalled();
  });

  it.each(["", "DISCONNEC", "disconnect", "DISCONNECTED"])(
    "does not disconnect when %j is typed",
    (value) => {
      render(withWallet());
      openModal();
      fireEvent.change(input(), { target: { value } });

      expect(confirmButton()).toBeDisabled();
      // Enter submits the form without going through the button.
      fireEvent.submit(input().closest("form")!);
      expect(wallet.disconnect).not.toHaveBeenCalled();
    }
  );

  it.each(["DISCONNECT", " DISCONNECT "])("disconnects once %j is typed", (value) => {
    render(withWallet());
    openModal();
    fireEvent.change(input(), { target: { value } });
    fireEvent.click(confirmButton());

    expect(wallet.disconnect).toHaveBeenCalledTimes(1);
    expect(dialog()).not.toBeInTheDocument();
  });

  it.each([
    ["Cancel", () => fireEvent.click(screen.getByRole("button", { name: "Cancel" }))],
    ["Escape", () => fireEvent.keyDown(input(), { key: "Escape" })],
    ["the backdrop", () => fireEvent.click(dialog()!.parentElement!)],
  ])("closes via %s, keeps the wallet and restores focus", (_label, close) => {
    render(withWallet());
    openModal();
    fireEvent.change(input(), { target: { value: "DISCONNECT" } });
    close();

    expect(dialog()).not.toBeInTheDocument();
    expect(wallet.disconnect).not.toHaveBeenCalled();
    expect(trigger()).toHaveFocus();

    // A cancelled prompt must not leave the word pre-filled.
    openModal();
    expect(input()).toHaveValue("");
  });

  it("does not reopen after the wallet disconnects by itself and reconnects", () => {
    const { rerender } = render(withWallet());
    openModal();
    rerender(withWallet({ connected: false, publicKey: null }));
    expect(dialog()).not.toBeInTheDocument();

    rerender(withWallet());
    expect(dialog()).not.toBeInTheDocument();
  });

  it("asks again when the active account changes while open", () => {
    const { rerender } = render(withWallet());
    openModal();
    fireEvent.change(input(), { target: { value: "DISCONNECT" } });
    rerender(withWallet({ publicKey: "GNEW" + "A".repeat(52) }));

    expect(input()).toHaveValue("");
    expect(confirmButton()).toBeDisabled();
  });
});
