import { useId, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useFocusTrap } from "../hooks/useFocusTrap";

/** Typed verbatim in every locale, so it is deliberately not translated. */
export const DISCONNECT_CONFIRMATION = "DISCONNECT";

interface DisconnectWalletModalProps {
  /** Address of the wallet being unlinked, already shortened for display. */
  address: string;
  onConfirm: () => void;
  /** Must be referentially stable: a new identity re-runs the focus trap. */
  onCancel: () => void;
}

/**
 * Requires typing DISCONNECT before a wallet is unlinked (#1462).
 * Mount it only while open, so the typed text never outlives a prompt.
 */
export default function DisconnectWalletModal({
  address,
  onConfirm,
  onCancel,
}: DisconnectWalletModalProps) {
  const { t } = useTranslation();
  const id = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  const confirmed = text.trim() === DISCONNECT_CONFIRMATION;

  useFocusTrap(dialogRef, true, onCancel);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (confirmed) onConfirm();
  };

  // Portalled because the mobile nav drawer is transformed, which would
  // otherwise confine this fixed-position backdrop to the drawer.
  return createPortal(
    <div className="modal-backdrop" onClick={onCancel}>
      <div
        ref={dialogRef}
        className="modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-message`}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id={`${id}-title`}>{t("wallet.disconnectTitle", "Disconnect wallet?")}</h2>
        <p id={`${id}-message`} style={{ color: "var(--text-muted)" }}>
          {t(
            "wallet.disconnectMessage",
            "This will unlink {{address}} from this app. You will need to reconnect it to continue.",
            { address }
          )}
        </p>
        <form onSubmit={handleSubmit}>
          <label htmlFor={`${id}-input`} style={{ display: "block", marginBottom: "0.5rem" }}>
            {t("wallet.disconnectPrompt", "Type {{word}} to confirm", {
              word: DISCONNECT_CONFIRMATION,
            })}
          </label>
          <input
            id={`${id}-input`}
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={DISCONNECT_CONFIRMATION}
            autoComplete="off"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
          />
          <div className="modal-actions">
            <button type="button" onClick={onCancel}>
              {t("wallet.disconnectCancel", "Cancel")}
            </button>
            <button type="submit" className="btn-danger" disabled={!confirmed}>
              {t("wallet.disconnect", "Disconnect")}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
