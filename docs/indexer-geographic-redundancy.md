# Indexer geographic redundancy (#1488)

The indexer runs **active-passive in two AWS regions**. The primary region
indexes; the passive region runs the same server but does not poll or write
while the primary is healthy, so the two regions never race on the shared
cursor/event tables. On primary failure, two things move together:

1. **DNS** — Route53 health-checks the primary's `/health` endpoint and
   serves the secondary region's record when the primary is unhealthy
   (`infra/terraform/modules/indexer-failover`).
2. **Writer role** — the passive instance probes the primary itself and
   promotes itself to active indexing only after repeated consecutive
   failures (`server/src/indexer-failover.js`). When the primary recovers
   for repeated consecutive checks, it demotes back to passive.

## Configuration

Primary region:

```bash
INDEXER_ENABLED=true
INDEXER_ROLE=primary
INDEXER_REGION=us-east-1
INDEXER_PRIMARY_REGION=us-east-1
INDEXER_SECONDARY_REGION=eu-west-1
```

Passive region:

```bash
INDEXER_ENABLED=true
INDEXER_ROLE=passive
INDEXER_REGION=eu-west-1
INDEXER_PRIMARY_REGION=us-east-1
INDEXER_SECONDARY_REGION=eu-west-1
INDEXER_PRIMARY_HEALTH_URL=https://<primary-indexer-host>/health
# Optional tuning (defaults shown):
INDEXER_FAILOVER_FAILURE_THRESHOLD=3
INDEXER_FAILOVER_RECOVERY_THRESHOLD=2
INDEXER_FAILOVER_CHECK_INTERVAL_MS=30000
INDEXER_FAILOVER_CHECK_TIMEOUT_MS=5000
```

`INDEXER_ROLE` defaults to `standalone`, which preserves the existing
single-region behaviour. Config validation rejects a passive instance
without a primary health URL or with identical primary/secondary regions.

## Terraform

Deploy the server (with its ALB) in both regions, then instantiate the
failover module once:

```hcl
module "indexer_failover" {
  source = "../../modules/indexer-failover"

  hosted_zone_id         = "<route53-zone-id>"
  record_name            = "indexer.example.com"
  primary_region         = "us-east-1"
  secondary_region       = "eu-west-1"
  primary_alb_dns_name   = "<primary-alb-dns>"
  primary_alb_zone_id    = "<primary-alb-zone-id>"
  secondary_alb_dns_name = "<secondary-alb-dns>"
  secondary_alb_zone_id  = "<secondary-alb-zone-id>"
}
```

## Scope note

This change delivers the code and infrastructure definitions: role-aware
startup gating, the promotion/demotion monitor, config validation, and the
Route53 failover module. Actually provisioning the second region (applying
Terraform, pointing real ALBs/DNS at it) is an operator action with AWS
credentials and is not performed by this PR.
