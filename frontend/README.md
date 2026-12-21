
### Public identity links

Serve the SPA entry point on deep links. Use
/identity/{encoded DID}/attestation/{encoded credential ID} for details.
To show whether a DID has verified claims, embed the public badge with
an iframe such as the following. Substitute your host and URL-encoded DID.

```html
<iframe src="https://identity.example/badge/did%3Astellar%3AG..." title="Identity verification" width="340" height="120" loading="lazy"></iframe>
```

Allow framing only on the badge route. The activity grid counts loaded feed events by UTC date.
