const WEB3_STORAGE_UPLOAD_URL = "https://api.web3.storage/upload";

export class IpfsStorageError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = "IpfsStorageError";
  }
}

/** Pin JSON through web3.storage. The token is never included in errors. */
export async function pinJson(document, {
  token = process.env.WEB3_STORAGE_TOKEN,
  fetchImpl = globalThis.fetch,
  endpoint = WEB3_STORAGE_UPLOAD_URL,
} = {}) {
  if (!token) throw new IpfsStorageError("WEB3_STORAGE_TOKEN is not configured.");
  if (typeof fetchImpl !== "function") throw new IpfsStorageError("A fetch implementation is required for IPFS uploads.");
  const body = new Blob([JSON.stringify(document)], { type: "application/json" });
  const form = new FormData();
  form.append("file", body, "did-document.json");
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
  } catch (error) {
    throw new IpfsStorageError("IPFS upload failed.", error);
  }
  if (!response.ok) throw new IpfsStorageError(`IPFS upload failed with status ${response.status}.`);
  let result;
  try { result = await response.json(); } catch (error) { throw new IpfsStorageError("IPFS upload returned invalid JSON.", error); }
  if (typeof result?.cid !== "string" || result.cid.length === 0) throw new IpfsStorageError("IPFS upload did not return a CID.");
  return result.cid;
}

/**
 * Pin a document and record a profile reference to the returned CID.
 * Returns `{ cid, referenceCount }`.
 */
export async function pinJsonForProfile(document, storage, options = {}) {
  if (!storage || typeof storage.pinJson !== "function") {
    throw new IpfsStorageError("An IPFS storage adapter is required.");
  }
  const cid = await storage.pinJson(document, options);
  const referenceCount = typeof storage.referenceCid === "function"
    ? storage.referenceCid(cid)
    : 1;
  return { cid, referenceCount };
}

/**
 * Create an app-friendly pinning adapter; unset tokens disable automatic pinning.
 *
 * The adapter tracks how many profiles reference each CID so that shared
 * content (e.g. default avatars) is never unpinned while another profile
 * still depends on it. `referenceCounts` may be supplied to share state
 * across adapter instances (or to back it with a persistent store).
 */
export function createIpfsStorage(config = {}, options = {}) {
  const token = config.web3StorageToken ?? process.env.WEB3_STORAGE_TOKEN;
  if (!token) return null;
  const referenceCounts = options.referenceCounts ?? new Map();

  const getReferenceCount = (cid) => referenceCounts.get(cid) ?? 0;

  const incrementReference = (cid) => {
    const next = getReferenceCount(cid) + 1;
    referenceCounts.set(cid, next);
    return next;
  };

  const decrementReference = (cid) => {
    const current = getReferenceCount(cid);
    if (current <= 1) {
      referenceCounts.delete(cid);
      return 0;
    }
    const next = current - 1;
    referenceCounts.set(cid, next);
    return next;
  };

  const isReferenced = (cid) => getReferenceCount(cid) > 0;

  return {
    pinJson: (document) => pinJson(document, { ...options, token }),
    getReferenceCount,
    incrementReference,
    decrementReference,
    isReferenced,
    /**
     * Record a profile reference to a CID. Returns the updated reference count.
     */
    referenceCid: (cid) => {
      if (typeof cid !== "string" || cid.length === 0) {
        throw new IpfsStorageError("A CID is required to reference IPFS content.");
      }
      return incrementReference(cid);
    },
    /**
     * Release a profile reference to a CID. Returns the remaining reference
     * count; callers should only unpin when this returns 0.
     */
    releaseCid: (cid) => {
      if (typeof cid !== "string" || cid.length === 0) {
        throw new IpfsStorageError("A CID is required to release IPFS content.");
      }
      return decrementReference(cid);
    },
    /**
     * Whether the CID is still referenced by any profile. Shared CIDs return
     * true and must not be unpinned.
     */
    isCidReferenced: (cid) => isReferenced(cid),
  };
}

/**
 * Decide whether a CID should be unpinned after a profile releases it.
 * Only unpins when the reference count drops to zero.
 */
export function shouldUnpinCid(storage, cid) {
  if (!storage || typeof storage.releaseCid !== "function") {
    throw new IpfsStorageError("An IPFS storage adapter with reference tracking is required.");
  }
  const remaining = storage.releaseCid(cid);
  return remaining === 0;
}
