import { useState } from "react";
import { CredentialClient } from "../../../sdk/src";
import type { WalletState } from "../hooks/useWallet";
import { getNetworkConfig } from "../network";
import { DidComparison, type ComparableDid } from "./DidComparison";

/**
 * Compare two wallets' identities side by side (#1455).
 * Attestations come from the credential contract. DID metadata is not loaded yet,
 * so both sides send empty metadata and the metadata diff stays empty.
 */
export default function DidComparisonPanel({ wallet }: { wallet: WalletState }) {
  const [leftInput, setLeftInput] = useState("");
  const [rightInput, setRightInput] = useState("");
  const [left, setLeft] = useState<ComparableDid | null>(null);
  const [right, setRight] = useState<ComparableDid | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async (address: string): Promise<ComparableDid> => {
    const client = new CredentialClient(getNetworkConfig());
    const caller = wallet.publicKey || address;
    const credentials = await client.getCredentialsBySubject(caller, address);
    return {
      did: address,
      attestations: credentials.map((c) => ({ id: String(c.id), credentialType: String(c.credentialType) })),
      metadata: {},
    };
  };

  const handleCompare = async () => {
    const a = leftInput.trim();
    const b = rightInput.trim();
    if (!a || !b) return;
    setLoading(true);
    setError(null);
    try {
      const [l, r] = await Promise.all([load(a), load(b)]);
      setLeft(l);
      setRight(r);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Could not load one of the identities.");
      setLeft(null);
      setRight(null);
    } finally {
      setLoading(false);
    }
  };

  return (
    <section aria-labelledby="did-compare-heading" className="did-compare-panel">
      <h2 id="did-compare-heading">Compare identities</h2>
      <div className="did-compare-inputs">
        <label>
          First address
          <input value={leftInput} onChange={(e) => setLeftInput(e.target.value)} placeholder="G…" />
        </label>
        <label>
          Second address
          <input value={rightInput} onChange={(e) => setRightInput(e.target.value)} placeholder="G…" />
        </label>
        <button onClick={handleCompare} disabled={loading || !leftInput.trim() || !rightInput.trim()}>
          {loading ? "Loading…" : "Compare"}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {left && right && <DidComparison left={left} right={right} />}
    </section>
  );
}
