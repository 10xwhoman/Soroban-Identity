
### Evidence uploads

Set VITE_IPFS_UPLOAD_URL to a trusted upload proxy accepting multipart POST
with a file field. The JSON response should contain cid, Hash or IpfsHash.
Keep pinning credentials on the server. Files are limited to 1 MiB and
users must confirm publication before the upload begins.
