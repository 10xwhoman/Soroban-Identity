import { useId, useState } from "react";
import type { FeeEstimate } from "../utils/feeEstimate";
import { formatUsd, formatXlm } from "../utils/feeEstimate";
import type { FeeEstimateStatus } from "../hooks/useFeeEstimate";

interface FeeEstimatorProps {
  estimate: FeeEstimate | null;
  status: FeeEstimateStatus;
  xlmUsd: number | null;
  defaultOpen?: boolean;
}

/**
 * Collapsible gas-fee breakdown shown above a "Sign & Submit" button.
 * Purely presentational: toggling open/closed never re-runs simulation —
 * the estimate comes from useFeeEstimate, which depends only on form inputs.
 */
export default function FeeEstimator({ estimate, status, xlmUsd, defaultOpen = false }: FeeEstimatorProps) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();

  const summary =
    status === "loading"
      ? "Estimating…"
      : status === "error"
        ? "Unable to estimate"
        : estimate
          ? formatXlm(estimate.totalFee)
          : "—";

  return (
    <div className="fee-estimator" style={{ border: "1px solid var(--border, #e5e7eb)", borderRadius: "0.5rem", padding: "0.5rem 0.75rem", marginBottom: "0.75rem", fontSize: "0.85rem" }}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((v) => !v)}
        style={{ background: "none", border: "none", padding: 0, cursor: "pointer", width: "100%", display: "flex", justifyContent: "space-between", color: "inherit" }}
      >
        <span>{open ? "▾" : "▸"} Estimated network fee</span>
        <span aria-live="polite">{summary}</span>
      </button>
      <div id={bodyId} hidden={!open} style={{ marginTop: "0.5rem" }}>
        {status === "error" && (
          <p role="status" style={{ margin: 0, color: "var(--text-muted)" }}>
            Unable to estimate — the simulation failed. You can still submit; your wallet will show the final fee.
          </p>
        )}
        {status === "idle" && (
          <p style={{ margin: 0, color: "var(--text-muted)" }}>Fill in the form to see an estimate.</p>
        )}
        {status === "loading" && <p aria-busy="true" style={{ margin: 0 }}>Simulating transaction…</p>}
        {status === "ready" && estimate && (
          <table style={{ width: "100%" }}>
            <tbody>
              <tr>
                <td>Resource fee</td>
                <td>{formatXlm(estimate.resourceFee)}</td>
                <td>{formatUsd(estimate.resourceFee, xlmUsd)}</td>
              </tr>
              <tr>
                <td>Inclusion fee</td>
                <td>{formatXlm(estimate.inclusionFee)}</td>
                <td>{formatUsd(estimate.inclusionFee, xlmUsd)}</td>
              </tr>
              <tr style={{ fontWeight: 600 }}>
                <td>Total</td>
                <td>{formatXlm(estimate.totalFee)}</td>
                <td>{formatUsd(estimate.totalFee, xlmUsd)}</td>
              </tr>
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
