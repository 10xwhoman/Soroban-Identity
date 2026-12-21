/**
 * Human-readable breakdown of a Soroban transaction XDR (#1457), shown to the
 * user before the wallet is asked to sign it.
 */
import {
  Address,
  FeeBumpTransaction,
  TransactionBuilder,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";

export const STROOPS_PER_XLM = 10_000_000;

export interface XdrPreviewArg {
  /** ScVal type, e.g. "scvAddress", "scvU64". */
  type: string;
  /** JSON-friendly rendering of the decoded value. */
  value: string;
}

export interface XdrPreviewOperation {
  type: string;
  /** Contract address for invokeContract host functions. */
  contractId?: string;
  /** Contract function name for invokeContract host functions. */
  functionName?: string;
  args: XdrPreviewArg[];
}

export interface XdrPreview {
  source: string;
  /** Total max fee in stroops (outer fee for fee-bump transactions). */
  feeStroops: string;
  /** Same fee formatted in XLM. */
  feeXlm: string;
  /** Soroban resource fee in stroops, when present in the transaction data. */
  resourceFeeStroops?: string;
  sequence?: string;
  memo?: string;
  isFeeBump: boolean;
  operations: XdrPreviewOperation[];
}

/** Formats a stroop amount as XLM without floating-point rounding. */
export function stroopsToXlm(stroops: string | number | bigint): string {
  const v = BigInt(stroops);
  const whole = v / BigInt(STROOPS_PER_XLM);
  const frac = (v % BigInt(STROOPS_PER_XLM)).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) {
    return `0x${Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  }
  try {
    return JSON.stringify(value, (_k, v) => {
      if (typeof v === "bigint") return v.toString();
      if (v instanceof Uint8Array) return stringify(v);
      return v;
    });
  } catch {
    return String(value);
  }
}

export function describeScVal(val: xdr.ScVal): XdrPreviewArg {
  const type = val.switch().name;
  let value: string;
  try {
    value = stringify(scValToNative(val));
  } catch {
    value = val.toXDR("base64");
  }
  return { type, value };
}

function describeOperation(op: Transaction["operations"][number]): XdrPreviewOperation {
  if (op.type !== "invokeHostFunction") return { type: op.type, args: [] };
  const fn = (op as { func: xdr.HostFunction }).func;
  if (fn.switch() !== xdr.HostFunctionType.hostFunctionTypeInvokeContract()) {
    return { type: `invokeHostFunction (${fn.switch().name})`, args: [] };
  }
  const invoke = fn.invokeContract();
  return {
    type: op.type,
    contractId: Address.fromScAddress(invoke.contractAddress()).toString(),
    functionName: invoke.functionName().toString(),
    args: invoke.args().map(describeScVal),
  };
}

function memoText(tx: Transaction): string | undefined {
  const memo = tx.memo;
  if (!memo || memo.type === "none" || memo.value == null) return undefined;
  return typeof memo.value === "string" ? memo.value : stringify(memo.value);
}

/** Decodes a transaction envelope XDR (base64) into a preview. Throws on invalid XDR. */
export function parseXdrPreview(envelopeXdr: string, networkPassphrase: string): XdrPreview {
  const parsed = TransactionBuilder.fromXDR(envelopeXdr, networkPassphrase);
  const isFeeBump = parsed instanceof FeeBumpTransaction;
  const inner: Transaction = isFeeBump ? (parsed as FeeBumpTransaction).innerTransaction : (parsed as Transaction);

  let resourceFeeStroops: string | undefined;
  try {
    const ext = inner.toEnvelope().v1().tx().ext();
    if (ext.switch() === 1) resourceFeeStroops = ext.sorobanData().resourceFee().toString();
  } catch {
    // Not a v1 envelope or no Soroban data.
  }

  return {
    source: isFeeBump ? (parsed as FeeBumpTransaction).feeSource : inner.source,
    feeStroops: parsed.fee,
    feeXlm: stroopsToXlm(parsed.fee),
    resourceFeeStroops,
    sequence: inner.sequence,
    memo: memoText(inner),
    isFeeBump,
    operations: inner.operations.map(describeOperation),
  };
}
