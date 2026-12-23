import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { nativeToScVal, scValToNative } from "@stellar/stellar-sdk";
import { getNetworkConfig } from "../network";
import { useWalletContext } from "../context/WalletContext";
import { useSorobanInvoke } from "../hooks/useSorobanInvoke";
import { useToast } from "../context/ToastContext";
import { handleError } from "../utils/handleError";
import { useFeeEstimate } from "../hooks/useFeeEstimate";
import FeeEstimator from "./FeeEstimator";

interface ClaimSubmissionFormProps {
  onSubmitted?: (credentialId: string) => void;
}

const CLAIM_TYPES = ["Kyc", "Reputation", "Achievement", "Custom"] as const;
const MAX_EVIDENCE_BYTES = 1024 * 1024; // 1MB UI guard

const STEPS = ["Claim Details", "Evidence Upload", "Review", "Confirm & Sign"] as const;
const WIZARD_STORAGE_KEY = "claim-wizard-v1";

interface WizardSnapshot {
  step: number;
  claimType: (typeof CLAIM_TYPES)[number];
  claimValue: string;
}

function readWizardSnapshot(): WizardSnapshot | null {
  try {
    const raw = sessionStorage.getItem(WIZARD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WizardSnapshot>;
    const step =
      typeof parsed.step === "number" && parsed.step >= 0 && parsed.step < STEPS.length
        ? Math.floor(parsed.step)
        : 0;
    const claimType = CLAIM_TYPES.includes(parsed.claimType as (typeof CLAIM_TYPES)[number])
      ? (parsed.claimType as (typeof CLAIM_TYPES)[number])
      : "Kyc";
    const claimValue = typeof parsed.claimValue === "string" ? parsed.claimValue : "";
    return { step, claimType, claimValue };
  } catch {
    return null;
  }
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export default function ClaimSubmissionForm({ onSubmitted }: ClaimSubmissionFormProps) {
  const wallet = useWalletContext();
  const toast = useToast();
  const invokeContract = useSorobanInvoke();
  const initial = useMemo(() => readWizardSnapshot(), []);
  const [step, setStep] = useState(initial?.step ?? 0);
  const [claimType, setClaimType] = useState<(typeof CLAIM_TYPES)[number]>(initial?.claimType ?? "Kyc");
  const [claimValue, setClaimValue] = useState(initial?.claimValue ?? "");
  const [evidenceFile, setEvidenceFile] = useState<File | null>(null);
  const [evidenceHash, setEvidenceHash] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [cid, setCid] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Persist wizard state so it survives a React fast-refresh in development.
  useEffect(() => {
    try {
      sessionStorage.setItem(
        WIZARD_STORAGE_KEY,
        JSON.stringify({ step, claimType, claimValue } satisfies WizardSnapshot)
      );
    } catch {
      // Storage unavailable (private mode); wizard still works in memory.
    }
  }, [step, claimType, claimValue]);

  // Keep the browser back button inside the wizard instead of leaving the page.
  const stepRef = useRef(step);
  stepRef.current = step;
  useEffect(() => {
    window.history.pushState({ claimWizardStep: stepRef.current }, "");
    const onPopState = (e: PopStateEvent) => {
      const target = (e.state as { claimWizardStep?: number } | null)?.claimWizardStep;
      if (typeof target === "number") {
        setStep(Math.max(0, Math.min(STEPS.length - 1, target)));
      } else {
        setStep((s) => Math.max(0, s - 1));
        window.history.pushState({ claimWizardStep: Math.max(0, stepRef.current - 1) }, "");
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const step1Valid = claimValue.trim().length > 0;
  const step2Valid = !evidenceFile || !!evidenceHash;
  const step3Valid = step1Valid && step2Valid;
  const canAdvance = step === 0 ? step1Valid : step === 1 ? step2Valid : step === 2 ? step3Valid : true;

  const canSubmit = useMemo(
    () => wallet.connected && !!wallet.publicKey && step1Valid && step2Valid && !submitting,
    [step1Valid, step2Valid, submitting, wallet.connected, wallet.publicKey]
  );

  const goNext = () => {
    if (!canAdvance) return;
    setError(null);
    setStep((s) => Math.min(STEPS.length - 1, s + 1));
  };

  const goBack = () => {
    setError(null);
    setStep((s) => Math.max(0, s - 1));
  };

  const buildArgs = useCallback(() => {
    if (!wallet.publicKey || !claimValue.trim()) return null;
    if (evidenceFile && !evidenceHash) return null;
    const claimsMap: Record<string, string> = {
      claim_type: claimType,
      claim_value: claimValue.trim(),
    };
    if (evidenceFile && evidenceHash) {
      claimsMap.evidence_name = evidenceFile.name;
      claimsMap.evidence_size = String(evidenceFile.size);
      claimsMap.evidence_sha256 = evidenceHash;
    }

    // Reuse existing contract flow: issue a self-attested credential carrying
    // the claim payload and evidence hash. This avoids guessing contract methods
    // that may not exist in the deployed IdentityManager.
    const claimsHashHex = evidenceHash
      ? evidenceHash.padEnd(64, "0").slice(0, 64)
      : "0000000000000000000000000000000000000000000000000000000000000000";
    const sigHex = "0".repeat(128);

    return [
      nativeToScVal(wallet.publicKey, { type: "address" }),
      nativeToScVal(wallet.publicKey, { type: "address" }),
      nativeToScVal(claimType, { type: "symbol" }),
      nativeToScVal(claimsMap, { type: "map" }),
      nativeToScVal(Uint8Array.from(claimsHashHex.match(/.{2}/g)!.map((b) => parseInt(b, 16))), { type: "bytes" }),
      nativeToScVal(Uint8Array.from(sigHex.match(/.{2}/g)!.map((b) => parseInt(b, 16))), { type: "bytes" }),
      nativeToScVal(BigInt(0), { type: "u64" }),
    ];
  }, [wallet.publicKey, claimType, claimValue, evidenceFile, evidenceHash]);

  const { estimate, status: feeStatus, xlmUsd, refreshPriceBeforeSubmit } = useFeeEstimate({
    contractId: getNetworkConfig().credentialManagerId,
    method: "issue_credential",
    buildArgs,
    source: wallet.connected ? wallet.publicKey : null,
    deps: [claimType, claimValue.trim(), evidenceHash],
  });

  const onEvidenceChange = async (file: File | null) => {
    if (progress !== null || submitting) return;
    setCid("");
    setEvidenceFile(file);
    setEvidenceHash(null);
    setError(null);
    if (!file) return;
    if (file.size > MAX_EVIDENCE_BYTES) {
      setError("Evidence file is too large. Please upload a file 1MB or smaller.");
      return;
    }
    if (
      !window.confirm("Upload this file to IPFS? Anyone with the CID may access it permanently.")
    ) {
      setEvidenceFile(null);
      return;
    }
    setProgress(0);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      setCid(await uploadEvidence(file, setProgress));
      setEvidenceHash(toHex(new Uint8Array(digest)));
    } catch (e) {
      setError(String(e));
    } finally {
      setProgress(null);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!wallet.connected || !wallet.publicKey) {
      setError("Connect your wallet to submit a claim.");
      return;
    }
    if (!claimValue.trim()) {
      setError("Claim value is required.");
      return;
    }
    if (evidenceFile && !evidenceHash) {
      setError("Evidence is still processing. Please wait a moment.");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const args = buildArgs();
      if (!args) throw new Error("Claim is incomplete.");
      await refreshPriceBeforeSubmit();
      const { returnValue } = await invokeContract({
        contractId: getNetworkConfig().credentialManagerId,
        method: "issue_credential",
        args,
      });

      const raw = scValToNative(returnValue as any) as Uint8Array;
      const credentialId = toHex(new Uint8Array(raw));
      toast.success("Claim submitted successfully.");
      setClaimValue("");
      setEvidenceFile(null);
      setEvidenceHash(null);
      setCid("");
      setStep(0);
      try {
        sessionStorage.removeItem(WIZARD_STORAGE_KEY);
      } catch {
        // ignore
      }
      onSubmitted?.(credentialId);
    } catch (err) {
      const message = handleError(err);
      setError(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="card" style={{ marginTop: "1rem" }}>
      <h2 style={{ marginTop: 0 }}>Submit Claim</h2>
      <p style={{ color: "var(--text-muted)", marginTop: 0 }}>
        Submit a new claim with a type, value, and optional evidence file. Evidence is hashed
        locally and the hash is included in the claim payload.
      </p>
      <ol className="wizard-steps" aria-label="Claim submission progress">
        {STEPS.map((label, i) => (
          <li
            key={label}
            className={i === step ? "active" : i < step ? "done" : ""}
            aria-current={i === step ? "step" : undefined}
          >
            {i + 1}. {label}
          </li>
        ))}
      </ol>

      <form onSubmit={handleSubmit}>
        {step === 0 && (
          <>
            <div className="field">
              <label htmlFor="claim-type">Claim type</label>
              <select
                id="claim-type"
                value={claimType}
                onChange={(e) => setClaimType(e.target.value as (typeof CLAIM_TYPES)[number])}
                disabled={submitting}
              >
                {CLAIM_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor="claim-value">Claim value</label>
              <input
                id="claim-value"
                type="text"
                value={claimValue}
                onChange={(e) => setClaimValue(e.target.value)}
                placeholder="e.g. Email verified, GitHub contributor, etc."
                maxLength={256}
                disabled={submitting}
                required
              />
              {!step1Valid && (
                <p style={{ margin: "0.5rem 0 0", fontSize: "0.8rem", color: "var(--error-text)" }}>
                  Claim value is required.
                </p>
              )}
            </div>
          </>
        )}

        {step === 1 && (
        <div className="field">
          <div
            style={{ padding: 16, border: "2px dashed currentColor" }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              void onEvidenceChange(e.dataTransfer.files[0] ?? null);
            }}
          >
            <label htmlFor="claim-evidence">Drop evidence or choose a file (optional)</label>
            {progress !== null && <progress max={100} value={progress} />}
            {cid && evidenceFile && <output>IPFS CID {cid}</output>}
            <input
              id="claim-evidence"
              type="file"
              onChange={(e) => {
                void onEvidenceChange(e.target.files?.[0] ?? null);
                e.target.value = "";
              }}
              disabled={submitting}
            />
          </div>
          {evidenceFile && (
            <button
              type="button"
              disabled={submitting || progress !== null}
              onClick={() => void onEvidenceChange(null)}
            >
              Remove file
            </button>
          )}
          {evidenceFile && (
            <p style={{ margin: "0.5rem 0 0", fontSize: "0.8rem", color: "var(--text-muted)" }}>
              {evidenceFile.name} ({Math.ceil(evidenceFile.size / 1024)} KB)
              {evidenceHash ? " - hash ready" : " - hashing..."}
            </p>
          )}
        </div>

        {error && (
          <div className="error" role="alert" style={{ marginBottom: "0.75rem" }}>
            {error}
          </div>
        )}

        <FeeEstimator estimate={estimate} status={feeStatus} xlmUsd={xlmUsd} />

        <button type="submit" className="btn-primary" disabled={!canSubmit}>
          {submitting ? "Submitting..." : "Submit Claim"}
        </button>
      </form>
    </div>
  );
}
