import { useEffect, useState } from "react";
import { Address, xdr } from "@stellar/stellar-sdk";
import { useWalletContext } from "../context/WalletContext";
import { getNetworkConfig } from "../network";
import { getIndexerBaseUrl } from "../utils/identityApi";
import { useSorobanInvoke } from "../hooks/useSorobanInvoke";

type Row = { id: string; issuer: string; revoked: boolean };
export default function BatchRevoke() {
  const { publicKey } = useWalletContext();
  const invoke = useSorobanInvoke();
  const [ids, setIds] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const contractId = getNetworkConfig().credentialManagerId;
  useEffect(() => {
    const abort = new AbortController();
    setIds([]);
    setSelected([]);
    if (!publicKey) return;
    async function load() {
      const active = new Set<string>();
      let cursor = "";
      do {
        const res = await fetch(
          getIndexerBaseUrl() +
            "/credentials?limit=50" +
            (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""),
          { signal: abort.signal }
        );
        if (!res.ok) throw Error("Unable to load credentials");
        const page = await res.json();
        for (const row of page.items as Row[]) {
          if (!row.revoked && row.issuer === publicKey && /^[a-f0-9]{64}$/i.test(row.id))
            active.add(row.id);
        }
        cursor = page.nextCursor;
      } while (cursor);
      if (!abort.signal.aborted) setIds([...active]);
    }
    load().catch((e) => {
      if (!abort.signal.aborted) setMessage(String(e));
    });
    return () => abort.abort();
  }, [publicKey, contractId]);
  async function revoke() {
    if (
      !publicKey ||
      busy ||
      !selected.length ||
      !confirm("Revoke " + selected.length + " credentials permanently?")
    )
      return;
    setBusy(true);
    try {
      const result = await invoke({
        contractId,
        method: "revoke_credentials_batch",
        args: [
          new Address(publicKey).toScVal(),
          xdr.ScVal.scvVec(
            selected.map((id) =>
              xdr.ScVal.scvBytes(
                Uint8Array.from(id.match(/../g)!, (h) => parseInt(h, 16)) as Buffer
              )
            )
          ),
          xdr.ScVal.scvU32(0),
        ],
      });
      setMessage("Confirmed " + result.hash);
      setIds(ids.filter((id) => !selected.includes(id)));
      setSelected([]);
    } catch (e) {
      setMessage(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <fieldset disabled={busy}>
      <legend>Revoke issued attestations</legend>
      {ids.map((id) => (
        <div key={id}>
          <label>
            <input
              type="checkbox"
              checked={selected.includes(id)}
              disabled={selected.length >= 50 && !selected.includes(id)}
              onChange={(e) =>
                setSelected(e.target.checked ? [...selected, id] : selected.filter((i) => i !== id))
              }
            />
            {id}
          </label>
        </div>
      ))}
      <button disabled={!selected.length} onClick={revoke}>
        Revoke selected ({selected.length})
      </button>
      <p role="status">{message}</p>
    </fieldset>
  );
}
