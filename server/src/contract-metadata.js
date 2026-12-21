/**
 * Contract WASM metadata extraction (#1551).
 *
 * Fetches a deployed contract's WASM by hash from Soroban RPC and extracts a
 * human-readable summary of its exported functions and storage key schema
 * (the `DataKey`-style UDT unions/enums embedded in the contract spec), so the
 * admin upgrade diff viewer can compare two hashes.
 */
import { contract, rpc, xdr } from "@stellar/stellar-sdk";

const HASH_RE = /^[0-9a-f]{64}$/i;

export function isWasmHash(value) {
  return typeof value === "string" && HASH_RE.test(value);
}

/** Render an ScSpecTypeDef as a short Rust-like type string. */
export function typeToString(def) {
  const name = def.switch().name.replace(/^scSpecType/, "");
  switch (def.switch()) {
    case xdr.ScSpecType.scSpecTypeOption():
      return `Option<${typeToString(def.option().valueType())}>`;
    case xdr.ScSpecType.scSpecTypeVec():
      return `Vec<${typeToString(def.vec().elementType())}>`;
    case xdr.ScSpecType.scSpecTypeMap():
      return `Map<${typeToString(def.map().keyType())}, ${typeToString(def.map().valueType())}>`;
    case xdr.ScSpecType.scSpecTypeResult():
      return `Result<${typeToString(def.result().okType())}, ${typeToString(def.result().errorType())}>`;
    case xdr.ScSpecType.scSpecTypeTuple():
      return `(${def.tuple().valueTypes().map(typeToString).join(", ")})`;
    case xdr.ScSpecType.scSpecTypeBytesN():
      return `BytesN<${def.bytesN().n()}>`;
    case xdr.ScSpecType.scSpecTypeUdt():
      return def.udt().name().toString();
    default:
      return name;
  }
}

const STORAGE_KEY_RE = /key/i;

/** Summarise spec entries into { functions, storageKeys }. */
export function summarizeSpec(entries) {
  const functions = [];
  const storageKeys = [];
  for (const entry of entries) {
    const kind = entry.switch();
    if (kind === xdr.ScSpecEntryKind.scSpecEntryFunctionV0()) {
      const fn = entry.functionV0();
      const name = fn.name().toString();
      if (name.startsWith("__")) continue;
      const inputs = fn.inputs().map((i) => `${i.name().toString()}: ${typeToString(i.type())}`);
      const outputs = fn.outputs().map(typeToString);
      functions.push({
        name,
        signature: `${name}(${inputs.join(", ")})${outputs.length ? ` -> ${outputs.join(", ")}` : ""}`,
      });
    } else if (kind === xdr.ScSpecEntryKind.scSpecEntryUdtUnionV0()) {
      const u = entry.udtUnionV0();
      const name = u.name().toString();
      if (!STORAGE_KEY_RE.test(name)) continue;
      for (const c of u.cases()) {
        const isTuple = c.switch() === xdr.ScSpecUdtUnionCaseV0Kind.scSpecUdtUnionCaseTupleV0();
        const caseName = isTuple ? c.tupleCase().name().toString() : c.voidCase().name().toString();
        const fields = isTuple ? c.tupleCase().type().map(typeToString) : [];
        storageKeys.push({ name: `${name}::${caseName}`, schema: fields.length ? `${caseName}(${fields.join(", ")})` : caseName });
      }
    } else if (kind === xdr.ScSpecEntryKind.scSpecEntryUdtEnumV0()) {
      const e = entry.udtEnumV0();
      const name = e.name().toString();
      if (!STORAGE_KEY_RE.test(name)) continue;
      for (const c of e.cases()) {
        storageKeys.push({ name: `${name}::${c.name().toString()}`, schema: `${c.name().toString()} = ${c.value()}` });
      }
    }
  }
  functions.sort((a, b) => a.name.localeCompare(b.name));
  storageKeys.sort((a, b) => a.name.localeCompare(b.name));
  return { functions, storageKeys };
}

/**
 * Cached metadata loader. WASM is content-addressed, so a hash's metadata
 * never changes and can be cached indefinitely (bounded LRU).
 */
export class ContractMetadataService {
  constructor(config, { server, maxEntries = 64 } = {}) {
    this.server = server ?? new rpc.Server(config.rpcUrl, { allowHttp: config.rpcUrl?.startsWith("http://") });
    this.cache = new Map();
    this.maxEntries = maxEntries;
  }

  async getMetadata(hash) {
    if (!isWasmHash(hash)) {
      const err = new Error("hash must be a 64-character hex WASM hash");
      err.status = 400;
      throw err;
    }
    const key = hash.toLowerCase();
    if (this.cache.has(key)) return this.cache.get(key);

    const wasm = await this.server.getContractWasmByHash(Buffer.from(key, "hex"));
    const spec = contract.Spec.fromWasm(Buffer.from(wasm));
    const metadata = { hash: key, wasmSize: wasm.length, ...summarizeSpec(spec.entries) };

    this.cache.set(key, metadata);
    if (this.cache.size > this.maxEntries) this.cache.delete(this.cache.keys().next().value);
    return metadata;
  }
}

/** In-memory log of admin approve/reject decisions on proposed upgrades. */
export class UpgradeDecisionLog {
  constructor() {
    this.entries = [];
  }

  record({ currentHash, proposedHash, decision, actor }) {
    if (!isWasmHash(currentHash) || !isWasmHash(proposedHash)) {
      const err = new Error("currentHash and proposedHash must be 64-character hex WASM hashes");
      err.status = 400;
      throw err;
    }
    if (decision !== "approved" && decision !== "rejected") {
      const err = new Error('decision must be "approved" or "rejected"');
      err.status = 400;
      throw err;
    }
    const entry = {
      currentHash: currentHash.toLowerCase(),
      proposedHash: proposedHash.toLowerCase(),
      decision,
      actor: actor ?? null,
      decidedAt: new Date().toISOString(),
    };
    this.entries.push(entry);
    return entry;
  }

  list() {
    return [...this.entries];
  }
}
