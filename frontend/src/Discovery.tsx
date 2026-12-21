import { useEffect, useState } from "react";
import { Joyride, STATUS } from "react-joyride";
import { fetchClaimStatuses, getIndexerBaseUrl } from "./utils/identityApi";

export function DiscoveryTour() {
  const [run, setRun] = useState(() => !localStorage.getItem("identity-tour-v1"));
  return (
    <>
      <button onClick={() => setRun(true)}>Explore the app</button>
      <Joyride
        continuous
        options={{ buttons: ["back", "skip", "primary"] }}
        run={run}
        steps={[
          {
            target: "#tab-dashboard",
            content: "Review your identity and recent activity on the dashboard.",
            skipBeacon: true,
          },
          {
            target: "#tab-credentials",
            content: "Open Credentials to review and verify attestations.",
          },
          { target: "#tab-privacy", content: "Choose what to share in privacy settings." },
        ]}
        onEvent={({ status }) => {
          if (status === STATUS.FINISHED || status === STATUS.SKIPPED) {
            localStorage.setItem("identity-tour-v1", "done");
            setRun(false);
          }
        }}
      />
    </>
  );
}

export function publicIdentityRoute(path: string) {
  const match = /^\/(?:badge\/([^/]+)|identity\/([^/]+)\/attestation\/([^/]+))\/?$/.exec(path);
  if (!match) return null;
  try {
    return (
      <PublicIdentity
        did={decodeURIComponent(match[1] || match[2])}
        id={match[3] && decodeURIComponent(match[3])}
      />
    );
  } catch {
    return <p>Invalid identity link</p>;
  }
}

function PublicIdentity({ did, id }: { did: string; id?: string }) {
  const [message, setMessage] = useState("Checking…");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      if (id) {
        const response = await fetch(
          getIndexerBaseUrl() + "/credentials/" + encodeURIComponent(id),
          { signal }
        );
        if (!response.ok) throw Error();
        const record = await response.json();
        if (record.subject !== did && "did:stellar:" + record.subject !== did) throw Error();
        setMessage(
          [
            record.credentialType || record.type,
            "Issuer " + record.issuer,
            record.revoked ? "Revoked" : "Issued",
          ].join(" · ")
        );
      } else {
        const statuses = Object.values(await fetchClaimStatuses(did, signal));
        setMessage(statuses.includes("verified") ? "✓ Has verified claims" : "No verified claims");
      }
    }
    load().catch(() => {
      if (!signal.aborted) setMessage("Verification unavailable");
    });
    return () => controller.abort();
  }, [did, id]);
  return (
    <main style={{ overflowWrap: "anywhere" }}>
      {id && <h1>Attestation {id}</h1>}
      <strong>{did}</strong>
      <div role="status">{message}</div>
    </main>
  );
}

export function ActivityYear({ events }: { events: { timestamp: number }[] }) {
  const day = 86400000;
  const today = Math.floor(Date.now() / day);
  const counts = new Map<number, number>();
  for (const event of events) {
    const key = Math.floor(event.timestamp / day);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return (
    <section aria-label="Activity over the last 365 days (UTC)" style={{ overflowX: "auto" }}>
      <h2>Daily activity · UTC</h2>
      <div
        style={{
          display: "grid",
          gridTemplateRows: "repeat(7,12px)",
          gridAutoFlow: "column",
          gridAutoColumns: 12,
          gap: 3,
        }}
      >
        {Array.from({ length: 365 }, (_, i) => {
          const date = today - 364 + i;
          const count = counts.get(date) || 0;
          const label = new Date(date * day).toISOString().slice(0, 10) + " · " + count + " events";
          return (
            <span
              key={date}
              role="img"
              aria-label={label}
              title={label}
              style={{
                gridRow: i === 0 ? new Date(date * day).getUTCDay() + 1 : undefined,
                background: ["#e6edf3", "#9be9a8", "#40c463", "#30a14e", "#216e39"][
                  Math.min(4, count)
                ],
              }}
            />
          );
        })}
      </div>
    </section>
  );
}
