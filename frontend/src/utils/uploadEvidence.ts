export function uploadEvidence(file: File, progress: (value: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const endpoint = import.meta.env.VITE_IPFS_UPLOAD_URL;
    if (!endpoint) throw Error("IPFS upload endpoint is not configured");
    const request = new XMLHttpRequest();
    request.open("POST", endpoint);
    request.responseType = "json";
    request.timeout = 90000;
    request.upload.onprogress = (e) => {
      if (e.lengthComputable) progress(Math.floor((100 * e.loaded) / e.total));
    };
    request.onerror =
      request.ontimeout =
      request.onabort =
        () => reject(Error("Evidence upload failed"));
    request.onload = () => {
      const cid = request.response?.cid ?? request.response?.Hash ?? request.response?.IpfsHash;
      if (request.status < 200 || request.status >= 300 || typeof cid !== "string" || !cid)
        reject(Error("Upload returned no IPFS CID"));
      else resolve(cid);
    };
    const data = new FormData();
    data.append("file", file);
    request.send(data);
  });
}
