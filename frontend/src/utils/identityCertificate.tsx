import { Document, Page, Text, View, StyleSheet, pdf } from "@react-pdf/renderer";
import type { Credential, DidDocument } from "../../../sdk/src/types";
import type { ReputationRecord, ScoreHistoryEntry } from "../../../sdk/src/reputation";
import { downloadFile } from "../export/download";

export interface IdentityCertificateInput {
  did: DidDocument;
  address: string;
  network: string;
  reputation?: ReputationRecord | null;
  scoreHistory?: ScoreHistoryEntry[];
  credentials?: Credential[];
}

const styles = StyleSheet.create({
  page: {
    paddingTop: 48,
    paddingBottom: 48,
    paddingHorizontal: 48,
    backgroundColor: "#ffffff",
  },
  header: {
    backgroundColor: "#0f172a",
    padding: 24,
    borderRadius: 6,
  },
  headerTitle: {
    color: "#ffffff",
    fontSize: 24,
    fontWeight: "bold",
  },
  headerSubtitle: {
    color: "#cbd5e1",
    fontSize: 10,
    marginTop: 4,
  },
  section: {
    marginTop: 20,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: "bold",
    color: "#0f172a",
    marginBottom: 8,
  },
  row: {
    flexDirection: "row",
    marginBottom: 4,
  },
  rowLabel: {
    width: 150,
    fontSize: 9,
    color: "#475569",
  },
  rowValue: {
    flex: 1,
    fontSize: 9,
    color: "#0f172a",
  },
  table: {
    borderWidth: 1,
    borderColor: "#cbd5e1",
  },
  tableRow: {
    flexDirection: "row",
    borderBottomWidth: 1,
    borderBottomColor: "#e2e8f0",
  },
  tableHeader: {
    backgroundColor: "#f1f5f9",
  },
  cell: {
    padding: 6,
    fontSize: 8,
    color: "#0f172a",
  },
  cellHeader: {
    padding: 6,
    fontSize: 8,
    fontWeight: "bold",
    color: "#0f172a",
  },
  cellWide: { width: "40%" },
  cellMedium: { width: "25%" },
  cellSmall: { width: "15%" },
  footer: {
    marginTop: 32,
    fontSize: 8,
    color: "#64748b",
  },
  statusActive: { color: "#047857", fontWeight: "bold" },
  statusInactive: { color: "#b91c1c", fontWeight: "bold" },
});

function isActive(credential: Credential, now: number): boolean {
  if (credential.revoked || credential.activationCancelled) return false;
  if (credential.activationTime !== 0 && credential.activationTime > now) return false;
  if (credential.expiresAt !== 0 && credential.expiresAt <= now) return false;
  return true;
}

function formatTimestamp(seconds: number): string {
  if (!seconds) return "-";
  return new Date(seconds * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

export function IdentityCertificateDocument({
  input,
}: {
  input: IdentityCertificateInput;
}) {
  const now = Math.floor(Date.now() / 1000);
  const { did, address, network, reputation, scoreHistory, credentials = [] } = input;
  const active = credentials.filter((credential) => isActive(credential, now));
  const didString = did.id || `did:stellar:${address}`;

  return (
    <Document title="Identity Certificate" author="Soroban Identity" subject="Identity and attestations">
      <Page size="A4" style={styles.page}>
        <View style={styles.header}>
          <Text style={styles.headerTitle}>Identity Certificate</Text>
          <Text style={styles.headerSubtitle}>
            {didString} · {network}
          </Text>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Identity</Text>
          <View style={styles.row}>
            <Text style={styles.rowLabel}>Stellar address</Text>
            <Text style={styles.rowValue}>{address}</Text>
          </View>
          <View style={styles.row}>
            <Text style={styles.rowLabel}>Status</Text>
            <Text style={did.active ? styles.statusActive : styles.statusInactive}>
              {did.active ? "Active" : "Deactivated"}
            </Text>
          </View>
          <View style={styles.row}>
            <Text style={styles.rowLabel}>Created</Text>
            <Text style={styles.rowValue}>{formatTimestamp(did.createdAt)}</Text>
          </View>
          <View style={styles.row}>
            <Text style={styles.rowLabel}>Last updated</Text>
            <Text style={styles.rowValue}>{formatTimestamp(did.updatedAt)}</Text>
          </View>
          {reputation ? (
            <>
              <View style={styles.row}>
                <Text style={styles.rowLabel}>Reputation score</Text>
                <Text style={styles.rowValue}>{reputation.score}</Text>
              </View>
              <View style={styles.row}>
                <Text style={styles.rowLabel}>Reporters</Text>
                <Text style={styles.rowValue}>{reputation.reporterCount}</Text>
              </View>
            </>
          ) : null}
        </View>

        {Object.keys(did.metadata ?? {}).length > 0 ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Identity attributes</Text>
            {Object.entries(did.metadata).map(([key, value]) => (
              <View style={styles.row} key={key}>
                <Text style={styles.rowLabel}>{key}</Text>
                <Text style={styles.rowValue}>{String(value)}</Text>
              </View>
            ))}
          </View>
        ) : null}

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Active attestations ({active.length})</Text>
          {active.length === 0 ? (
            <Text style={styles.rowValue}>No active attestations.</Text>
          ) : (
            <View style={styles.table}>
              <View style={[styles.tableRow, styles.tableHeader]}>
                <Text style={[styles.cellHeader, styles.cellWide]}>Type</Text>
                <Text style={[styles.cellHeader, styles.cellMedium]}>Issuer</Text>
                <Text style={[styles.cellHeader, styles.cellSmall]}>Issued</Text>
                <Text style={[styles.cellHeader, styles.cellSmall]}>Status</Text>
              </View>
              {active.map((credential) => (
                <View style={styles.tableRow} key={credential.id}>
                  <Text style={[styles.cell, styles.cellWide]}>{credential.credentialType}</Text>
                  <Text style={[styles.cell, styles.cellMedium]} numberOfLines={2}>
                    {credential.issuer}
                  </Text>
                  <Text style={[styles.cell, styles.cellSmall]}>
                    {new Date(credential.issuedAt * 1000).toISOString().slice(0, 10)}
                  </Text>
                  <Text style={[styles.cell, styles.cellSmall]}>Valid</Text>
                </View>
              ))}
            </View>
          )}
        </View>

        {scoreHistory && scoreHistory.length > 0 ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Recent reputation changes</Text>
            {scoreHistory.slice(0, 10).map((entry, index) => (
              <View style={styles.row} key={`${entry.reporter}-${entry.submittedAt}-${index}`}>
                <Text style={styles.rowLabel}>{formatTimestamp(entry.submittedAt)}</Text>
                <Text style={styles.rowValue}>
                  {entry.delta >= 0 ? "+" : ""}
                  {entry.delta} — {entry.reason}
                </Text>
              </View>
            ))}
          </View>
        ) : null}

        <Text style={styles.footer} fixed>
          This certificate was generated by Soroban Identity. Verify the identity at{" "}
          {`/verify/${address}`}. Attestations reflect credential-manager state at generation time.
        </Text>
      </Page>
    </Document>
  );
}

export async function downloadIdentityCertificate(
  input: IdentityCertificateInput,
): Promise<void> {
  const blob = await pdf(<IdentityCertificateDocument input={input} />).toBlob();
  downloadFile(blob, `soroban-identity-certificate-${input.address}.pdf`, "application/pdf");
}