# Production Deployment Playbook

> **Document ID:** DOC-13
> **Owner:** Platform Engineering
> **Last Reviewed:** 2025-01-15
> **Review Cadence:** Quarterly
> **Applies To:** Production environment (`prod`)

This playbook is the authoritative, step-by-step guide for deploying to production. It covers contract deployments, service deployments, post-deployment verification, rollback procedures, incident response, and escalation contacts.

**Related documents:**
- [Deployment Overview](./README.md)
- [Environment Configuration](./environments.md)
- [Incident Response Runbook](../runbooks/incident-response.md)
- [Rollback Runbook](../runbooks/rollback.md)
- [On-Call Handbook](../runbooks/on-call.md)
- [Monitoring & Alerting](../operations/monitoring.md)

---

## Table of Contents

1. [Roles & Responsibilities](#1-roles--responsibilities)
2. [Pre-Deployment Checklist](#2-pre-deployment-checklist)
3. [Deployment Steps — Contracts](#3-deployment-steps--contracts)
4. [Deployment Steps — Services](#4-deployment-steps--services)
5. [Post-Deployment Verification](#5-post-deployment-verification)
6. [Rollback Procedures](#6-rollback-procedures)
7. [Incident Response Playbook](#7-incident-response-playbook)
8. [Contact Escalation Matrix](#8-contact-escalation-matrix)
9. [Appendix: Quick Reference](#9-appendix-quick-reference)

---

## 1. Roles & Responsibilities

| Role | Responsibility |
|------|----------------|
| **Deployment Lead** | Owns the deployment window, executes or approves each step, is the single point of coordination. |
| **Release Manager** | Confirms release readiness, artifacts, and change tickets. |
| **On-Call Engineer** | Monitors dashboards and alerts during and after deployment; first responder to incidents. |
| **Contract Engineer** | Executes contract deployments and verifies on-chain state. |
| **Service Engineer** | Executes service deployments via blue-green pipeline. |
| **Comms Lead** | Handles internal and external status communications. |

> **Rule:** No production deployment proceeds without a named **Deployment Lead** and an active **On-Call Engineer**.

---

## 2. Pre-Deployment Checklist

Complete **every** item before starting. The Deployment Lead signs off on the checklist in the change ticket.

### 2.1 Release Readiness

- [ ] Change ticket / release record created and approved (link in deployment log).
- [ ] Release notes drafted and reviewed.
- [ ] All PRs for the release merged to the release branch; CI is green.
- [ ] Artifacts built, versioned, and published (container images, contract artifacts, migration bundles).
- [ ] Artifact checksums / digests recorded in the deployment log.
- [ ] No open `P0`/`P1` incidents or active freeze windows.
- [ ] Deployment window confirmed and communicated to stakeholders.

### 2.2 Environment & Configuration

- [ ] Target environment confirmed as `prod` (`ENVIRONMENT=prod`).
- [ ] Environment variables validated against `infrastructure/deployment/environment.sh` (see [Environment Configuration](./environments.md)).
- [ ] Secrets rotated / verified in the secret manager; no secrets in plaintext or logs.
- [ ] Database migrations reviewed, reversible, and tested on staging.
- [ ] Feature flags configured for the release (default state documented).

### 2.3 Contracts (if applicable)

- [ ] Contract audit completed and findings resolved.
- [ ] Contract addresses and network IDs confirmed for production.
- [ ] Deployer wallet funded and permissions verified.
- [ ] Upgrade / proxy admin ownership confirmed.
- [ ] Contract deployment dry-run completed on staging via `scripts/deploy.sh`.

### 2.4 Services (if applicable)

- [ ] Blue-green target slot capacity verified.
- [ ] Health check endpoints reachable and returning `200`.
- [ ] Load balancer / traffic switch plan confirmed.
- [ ] Rollback image / previous version identified and available.

### 2.5 Observability & Comms

- [ ] Dashboards and alerts are live and green.
- [ ] On-Call Engineer confirmed and reachable.
- [ ] Status page / comms channel ready for updates.
- [ ] Rollback owner identified and available for the full deployment window + 2 hours.

---

## 3. Deployment Steps — Contracts

> **Reference scripts:** `scripts/deploy.sh`, `contracts/deployment/lib.sh`
> **Runbook:** [Contract Deployment Runbook](../runbooks/contract-deployment.md)

Contracts are immutable once deployed. Treat every contract deployment as a high-risk change.

### 3.1 Prepare

1. Confirm the pre-deployment checklist (§2) is complete, with contract items (§2.3) signed off.
2. Load the production environment:

   ```bash
   source infrastructure/deployment/environment.sh prod
   ```

3. Verify the deployer identity and network:

   ```bash
   source contracts/deployment/lib.sh
   verify_deployer_identity
   verify_network_connection
   ```

4. Record the current on-chain state (addresses, balances, admin roles) in the deployment log.

### 3.2 Dry Run

5. Execute a dry run against the production configuration (no transactions broadcast):

   ```bash
   ./scripts/deploy.sh --env prod --dry-run
   ```

6. Review the dry-run output: target addresses, constructor args, gas estimates, and planned transactions. **Do not proceed if anything is unexpected.**

### 3.3 Deploy

7. Announce deployment start in the comms channel.
8. Execute the deployment:

   ```bash
   ./scripts/deploy.sh --env prod --confirm
   ```

9. Monitor transaction confirmations in real time. Do not interrupt the script mid-flight.
10. Capture all deployed addresses, transaction hashes, and block numbers from the output into the deployment log.

### 3.4 Verify On-Chain State

11. Verify deployed bytecode and constructor state:

   ```bash
   source contracts/deployment/lib.sh
   verify_deployment --address <DEPLOYED_ADDRESS>
   ```

12. Confirm ownership / admin roles are assigned to the correct multisig or governance address.
13. Confirm any post-deploy initialization transactions succeeded.
14. Update the deployment manifest / address registry and commit it.

> **If any verification step fails:** stop immediately and follow [§6.1 Contract Rollback](#61-contract-rollback).

---

## 4. Deployment Steps — Services

> **Reference scripts:** `infrastructure/deployment/blue-green.sh`, `infrastructure/deployment/environment.sh`
> **Runbook:** [Service Deployment Runbook](../runbooks/service-deployment.md)

Services are deployed using a **blue-green** strategy: the new version (green) is brought up alongside the current version (blue), verified, then traffic is switched.

### 4.1 Prepare

1. Confirm the pre-deployment checklist (§2) is complete, with service items (§2.4) signed off.
2. Load the production environment:

   ```bash
   source infrastructure/deployment/environment.sh prod
   ```

3. Confirm the current active slot (blue or green) and the previous stable image tag:

   ```bash
   ./infrastructure/deployment/blue-green.sh status
   ```

4. Record the current active slot and image digest in the deployment log.

### 4.2 Deploy to Inactive Slot

5. Announce deployment start in the comms channel.
6. Deploy the new version to the inactive slot:

   ```bash
   ./infrastructure/deployment/blue-green.sh deploy --image <NEW_IMAGE_DIGEST>
   ```

7. Wait for the inactive slot to report healthy:

   ```bash
   ./infrastructure/deployment/blue-green.sh health --slot <INACTIVE_SLOT>
   ```

8. Run smoke tests against the inactive slot's internal endpoint (see [Smoke Test Suite](../testing/smoke-tests.md)).

### 4.3 Switch Traffic

9. Switch production traffic to the new slot:

   ```bash
   ./infrastructure/deployment/blue-green.sh switch --to <INACTIVE_SLOT>
   ```

10. Monitor error rates, latency, and saturation dashboards for **10 minutes** before proceeding.
11. If metrics are healthy, mark the deployment complete and keep the previous slot warm for the rollback window (minimum 2 hours).

> **If metrics degrade:** immediately follow [§6.2 Service Rollback](#62-service-rollback).

---

## 5. Post-Deployment Verification

> **Reference scripts:** `scripts/post_deploy_health_check.sh`, `scripts/monitor-cutover.sh`
> **Runbook:** [Post-Deployment Verification Runbook](../runbooks/post-deploy-verification.md)

Verification runs for **at least 30 minutes** after the final deployment step, or until the Deployment Lead signs off.

### 5.1 Automated Health Checks

1. Run the post-deployment health check suite:

   ```bash
   ./scripts/post_deploy_health_check.sh --env prod
   ```

2. Confirm all checks pass. Any failure is a **stop-the-line** event — evaluate rollback (§6).

### 5.2 Cutover Monitoring

3. Run the cutover monitor for the observation window:

   ```bash
   ./scripts/monitor-cutover.sh --env prod --duration 30m
   ```

4. Confirm the following are within SLO thresholds:
   - Error rate (5xx) — no sustained increase over baseline.
   - p95 / p99 latency — within SLO.
   - Request throughput — matches expected traffic.
   - Queue depth / consumer lag — stable.
   - Database connection pool — healthy.

### 5.3 Functional Verification

5. Execute the production smoke test checklist:
   - [ ] Critical user journeys pass (see [Smoke Test Suite](../testing/smoke-tests.md)).
   - [ ] Authentication and authorization flows work.
   - [ ] External integrations respond correctly.
   - [ ] Contract read/write paths (if applicable) succeed.
6. Verify alerts are firing correctly (no silent failures) and dashboards show expected data.

### 5.4 Sign-Off

7. Record verification results in the deployment log.
8. Deployment Lead signs off and announces deployment completion in the comms channel.
9. Keep the previous version / slot warm until the rollback window closes (minimum 2 hours).

---

## 6. Rollback Procedures

> **Reference scripts:** `infrastructure/deployment/migrate-and-rollback.sh`, `infrastructure/deployment/blue-green.sh`
> **Runbook:** [Rollback Runbook](../runbooks/rollback.md)

**Decision authority:** The Deployment Lead or On-Call Engineer may initiate a rollback without waiting for full incident triage if user impact is confirmed or suspected.

### 6.1 Contract Rollback

Contracts are immutable; "rollback" means reverting application state or redirecting to a previous contract version.

1. **Assess:** Determine whether the issue is in contract logic, configuration, or integration.
2. If a proxy/upgradeable pattern is used, revert the implementation to the previous verified version using the governance upgrade path (see [Contract Upgrade Runbook](../runbooks/contract-upgrade.md)).
3. If contracts are non-upgradeable, pause affected contract functions (if a pause mechanism exists) and redirect dependent services to the previous contract address via configuration.
4. Update the address registry and deployment manifest to reflect the active version.
5. Verify on-chain state with `contracts/deployment/lib.sh` (`verify_deployment`).
6. Communicate the rollback and current state in the comms channel.

### 6.2 Service Rollback

Blue-green rollback is a traffic switch back to the previous slot.

1. **Immediate traffic rollback:**

   ```bash
   ./infrastructure/deployment/blue-green.sh rollback
   ```

   This switches traffic back to the previous stable slot.

2. Verify traffic is flowing to the previous slot:

   ```bash
   ./infrastructure/deployment/blue-green.sh status
   ```

3. Confirm health and metrics recover using `scripts/post_deploy_health_check.sh` and `scripts/monitor-cutover.sh`.

### 6.3 Database Migration Rollback

If the release included database migrations, use the migration-and-rollback script:

1. **Assess migration reversibility** before running. Confirm the rollback migration exists and has been tested.
2. Execute the coordinated rollback (reverts migrations and switches traffic):

   ```bash
   ./infrastructure/deployment/migrate-and-rollback.sh --env prod --to <PREVIOUS_VERSION>
   ```

3. Verify database schema state and application health.
4. If the migration is **not** reversible, escalate immediately to the Database Owner (see [§8](#8-contact-escalation-matrix)) — do not attempt manual schema changes in production.

### 6.4 Post-Rollback

- [ ] Confirm all health checks pass on the rolled-back version.
- [ ] Confirm metrics return to baseline.
- [ ] Update the deployment log with rollback details and timestamps.
- [ ] Open a post-incident review ticket.
- [ ] Freeze further deployments to the affected component until root cause is understood.

---

## 7. Incident Response Playbook

> **Runbook:** [Incident Response Runbook](../runbooks/incident-response.md)
> **On-Call:** [On-Call Handbook](../runbooks/on-call.md)

### 7.1 Severity Definitions

| Severity | Definition | Response Time | Examples |
|----------|------------|---------------|----------|
| **P0** | Complete outage or data loss/corruption risk | Immediate | Production down, funds at risk, data breach |
| **P1** | Major functionality degraded for many users | 15 minutes | Core flow failing, elevated error rate > 5% |
| **P2** | Partial degradation, workaround available | 1 hour | Non-critical feature broken, elevated latency |
| **P3** | Minor issue, no significant user impact | Next business day | Cosmetic bug, minor alert noise |

### 7.2 Incident Lifecycle

1. **Detect** — Alert fires, dashboard anomaly, or user report.
2. **Acknowledge** — On-Call Engineer acknowledges within the response-time SLA for the severity.
3. **Declare** — Open an incident channel (`#inc-<id>`) and assign an Incident Commander (IC).
4. **Triage** — Determine severity, blast radius, and whether rollback (§6) is warranted.
5. **Mitigate** — Stop the bleeding: rollback, feature-flag disable, traffic shift, or pause. **Mitigation precedes root-cause analysis.**
6. **Communicate** — Comms Lead posts status updates at a cadence appropriate to severity (P0: every 15 min; P1: every 30 min).
7. **Resolve** — Confirm recovery via health checks and monitoring; close the incident.
8. **Review** — Schedule a blameless post-incident review within 5 business days (P0/P1) or 10 business days (P2/P3).

### 7.3 During a Deployment Incident

1. **Stop the deployment immediately** — do not attempt to "push through."
2. If the issue correlates with the deployment, **roll back first** (§6), then investigate.
3. Preserve logs, metrics snapshots, and deployment artifacts for the post-incident review.
4. Notify the Deployment Lead and Release Manager.
5. Do not re-attempt the deployment until root cause is identified and a fix is validated on staging.

### 7.4 Communication Templates

**Initial notification (P0/P1):**
```
[INCIDENT] <SEVERITY> — <short description>
Impact: <what users/systems are affected>
Status: Investigating
IC: <name>  |  Channel: #inc-<id>
Next update: <time>
```

**Resolution notification:**
```
[RESOLVED] <SEVERITY> — <short description>
Duration: <start> – <end> (<total>)
Mitigation: <rollback / fix / etc.>
Follow-up: Post-incident review scheduled for <date>
```

---

## 8. Contact Escalation Matrix

Escalate in order. If the primary contact does not respond within the escalation window, move to the next contact.

### 8.1 Escalation Paths

| Level | Role | Contact | Escalation Window | When to Escalate |
|-------|------|---------|-------------------|------------------|
| **L1** | On-Call Engineer | PagerDuty: `platform-oncall` | 5 min | First responder to all alerts |
| **L2** | Deployment Lead | PagerDuty: `deploy-lead` | 10 min | L1 unresponsive or P1+ incident |
| **L3** | Engineering Manager, Platform | `#platform-leadership` / phone on-call sheet | 15 min | P0 incident or rollback decision needed |
| **L4** | Head of Engineering | On-call sheet (see [On-Call Handbook](../runbooks/on-call.md)) | 30 min | P0 with customer/data impact |
| **L5** | CTO / Executive On-Call | On-call sheet | 30 min | Prolonged P0, regulatory or security breach |

### 8.2 Functional Contacts

| Domain | Owner | Contact | Use For |
|--------|-------|---------|---------|
| **Contracts / On-Chain** | Contract Engineer | `#contracts-oncall` | Contract deployment, upgrade, on-chain incidents |
| **Services / Platform** | Service Engineer | `#platform-oncall` | Service deployment, blue-green, infra incidents |
| **Database** | Database Owner | `#db-oncall` | Migration rollback, schema issues, data integrity |
| **Security** | Security Team | `security@<org>` / `#security-incidents` | Suspected breach, key compromise, unauthorized access |
| **Infrastructure / Cloud** | SRE | `#sre-oncall` | Cloud provider outage, networking, capacity |
| **Communications** | Comms Lead | `#comms` | Status page, customer notifications, press |
| **Legal / Compliance** | Legal Team | `legal@<org>` | Regulatory impact, data-protection obligations |

> **Note:** PagerDuty schedules and phone numbers are maintained in the [On-Call Handbook](../runbooks/on-call.md). Keep this matrix in sync with that document.

### 8.3 Escalation Rules

- **P0:** Page L1 and L2 simultaneously; notify L3 within 15 minutes.
- **P1:** Page L1; escalate to L2 if unacknowledged in 10 minutes.
- **P2/P3:** Page L1; follow standard on-call rotation.
- **Security incidents:** Always notify the Security Team in parallel with the standard escalation path — do not wait for triage.
- **Data-loss or funds-at-risk:** Escalate directly to L3 and Security Team regardless of initial severity classification.

---

## 9. Appendix: Quick Reference

### 9.1 Script Reference

| Script | Purpose | Section |
|--------|---------|---------|
| `scripts/deploy.sh` | Contract deployment (supports `--dry-run`, `--confirm`) | [§3](#3-deployment-steps--contracts) |
| `contracts/deployment/lib.sh` | Contract deployment helpers (`verify_deployer_identity`, `verify_network_connection`, `verify_deployment`) | [§3](#3-deployment-steps--contracts) |
| `infrastructure/deployment/environment.sh` | Load environment configuration (`source ... prod`) | [§2.2](#22-environment--configuration) |
| `infrastructure/deployment/blue-green.sh` | Blue-green deploy, health, switch, status, rollback | [§4](#4-deployment-steps--services), [§6.2](#62-service-rollback) |
| `infrastructure/deployment/migrate-and-rollback.sh` | Coordinated migration + rollback | [§6.3](#63-database-migration-rollback) |
| `scripts/post_deploy_health_check.sh` | Automated post-deployment health checks | [§5.1](#51-automated-health-checks) |
| `scripts/monitor-cutover.sh` | Cutover monitoring over observation window | [§5.2](#52-cutover-monitoring) |

### 9.2 Deployment Log Template

```
Release:            <version / tag>
Change Ticket:      <link>
Deployment Lead:    <name>
On-Call Engineer:   <name>
Start Time:         <UTC timestamp>
End Time:           <UTC timestamp>
Artifacts:          <image digests / contract hashes>
Contract Addresses: <addresses + tx hashes>
Active Slot:        <blue | green>
Verification:       <pass | fail — details>
Rollback:           <none | details + timestamp>
Sign-Off:           <name + timestamp>
```

### 9.3 Common Failure Modes

| Symptom | Likely Cause | First Action |
|---------|--------------|--------------|
| Health check fails on inactive slot | Bad image / config | Do not switch traffic; inspect logs; redeploy or abort |
| Error rate spikes after switch | Regression in new version | Immediate blue-green rollback (§6.2) |
| Contract verification fails | Wrong args / network / deployer | Stop; do not initialize; escalate to Contract Engineer |
| Migration rollback fails | Non-reversible migration | Escalate to Database Owner immediately (§8.2) |
| Alerts not firing | Monitoring misconfiguration | Verify dashboards manually; notify SRE |

---

*This playbook is a living document. Propose changes via PR to `docs/deployment/playbook.md` and tag the Platform Engineering owner for review.*