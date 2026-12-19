import { parseStellarDid, resolveDidDocument } from "./did-resolver.js";

// The injected Soroban client must sign as the DID controller.
export function stellarDriver(client, registry) {
  async function write(method, id, metadata) {
    const { address, did } = parseStellarDid(id);
    const args = ["--controller", address];
    if (method !== "deactivate_did") {
      if (
        !metadata ||
        Array.isArray(metadata) ||
        !Object.keys(metadata).length ||
        typeof metadata !== "object" ||
        Object.values(metadata).some((v) => typeof v !== "string")
      ) {
        throw new TypeError("Provide a non-empty map of string metadata");
      }
      args.push("--metadata", JSON.stringify(metadata));
    }
    await client.invoke(registry, method, args);
    await client.didCache?.invalidate(address);
    return did;
  }
  return {
    create: (id, data) => write("create_did", id, data),
    update: (id, data) => write("update_did", id, data),
    deactivate: (id) => write("deactivate_did", id),
    resolve: (id, options) =>
      resolveDidDocument(id, (address) => client.resolveDid(address), options),
  };
}
