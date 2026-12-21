import { useEffect, useMemo } from "react";
import { parseXdrPreview, stroopsToXlm } from "../utils/xdrPreview";

export interface XdrPreviewDialogProps {
  open: boolean;
  xdr: string;
  networkPassphrase: string;
  onConfirm: () => void;
  onCancel: () => void;
}

const mono = { fontFamily: "monospace", fontSize: "0.8rem", wordBreak: "break-all" as const };

/**
 * Shows a human-readable breakdown of a Soroban transaction (contract
 * function, arguments, fee) before the wallet is asked to sign it (#1457).
 */
export default function XdrPreviewDialog({ open, xdr, networkPassphrase, onConfirm, onCancel }: XdrPreviewDialogProps) {
  const result = useMemo(() => {
    if (!open) return null;
    try {
      return { preview: parseXdrPreview(xdr, networkPassphrase), error: null };
    } catch (e) {
      return { preview: null, error: e instanceof Error ? e.message : "Unable to decode transaction" };
    }
  }, [open, xdr, networkPassphrase]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onCancel]);

  if (!open || !result) return null;
  const { preview, error } = result;

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div
        className="card modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="xdr-preview-title"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: 560, maxHeight: "85vh", overflowY: "auto" }}
      >
        <h2 id="xdr-preview-title">Review transaction</h2>
        {error && (
          <p role="alert" style={{ color: "var(--error, #dc2626)" }}>
            Could not decode this transaction: {error}. Only sign if you trust its source.
          </p>
        )}
        {preview && (
          <>
            {preview.operations.map((op, i) => (
              <section key={i} style={{ marginBottom: "0.75rem" }}>
                {op.functionName ? (
                  <>
                    <div>
                      Function: <strong>{op.functionName}</strong>
                    </div>
                    <div style={{ ...mono, color: "var(--text-muted)" }}>Contract: {op.contractId}</div>
                    {op.args.length > 0 ? (
                      <ol style={{ margin: "0.4rem 0 0", paddingLeft: "1.25rem" }} aria-label="Arguments">
                        {op.args.map((a, j) => (
                          <li key={j}>
                            <span style={{ color: "var(--text-muted)", fontSize: "0.75rem" }}>
                              {a.type.replace(/^scv/, "")}
                            </span>{" "}
                            <span style={mono}>{a.value}</span>
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <div style={{ color: "var(--text-muted)" }}>No arguments</div>
                    )}
                  </>
                ) : (
                  <div>Operation: <strong>{op.type}</strong></div>
                )}
              </section>
            ))}
            <dl style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "0.25rem 0.75rem", margin: "0 0 1rem" }}>
              <dt>Max fee</dt>
              <dd style={{ margin: 0 }}>
                {preview.feeXlm} XLM <span style={{ color: "var(--text-muted)" }}>({preview.feeStroops} stroops)</span>
              </dd>
              {preview.resourceFeeStroops && (
                <>
                  <dt>Resource fee</dt>
                  <dd style={{ margin: 0 }}>{stroopsToXlm(preview.resourceFeeStroops)} XLM</dd>
                </>
              )}
              <dt>Source</dt>
              <dd style={{ margin: 0, ...mono }}>{preview.source}</dd>
              {preview.memo && (
                <>
                  <dt>Memo</dt>
                  <dd style={{ margin: 0 }}>{preview.memo}</dd>
                </>
              )}
            </dl>
          </>
        )}
        <details style={{ marginBottom: "1rem" }}>
          <summary>Raw XDR</summary>
          <textarea readOnly value={xdr} rows={4} style={{ width: "100%", ...mono }} aria-label="Raw transaction XDR" />
        </details>
        <div style={{ display: "flex", gap: "0.5rem", justifyContent: "flex-end" }}>
          <button onClick={onCancel} autoFocus>Cancel</button>
          <button className="btn-primary" onClick={onConfirm}>Sign with wallet</button>
        </div>
      </div>
    </div>
  );
}
