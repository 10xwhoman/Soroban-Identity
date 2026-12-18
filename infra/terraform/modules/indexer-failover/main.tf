# Geographic redundancy for the indexer service (#1488).
#
# Active-passive across two AWS regions with DNS-based switchover:
# Route53 health-checks the primary region's indexer /health endpoint and
# serves the secondary region's record only when the primary is unhealthy.
# The passive instance itself also probes the primary and promotes itself
# to active indexing after repeated failures (server/src/indexer-failover.js),
# so DNS and the writer role move together and never split-brain.
#
# Usage: deploy the server in both regions (INDEXER_ROLE=primary in the
# primary region, INDEXER_ROLE=passive + INDEXER_PRIMARY_HEALTH_URL in the
# secondary), then instantiate this module once with both ALB DNS names.

variable "hosted_zone_id" {
  type        = string
  description = "Route53 hosted zone that owns the indexer hostname"
}

variable "record_name" {
  type        = string
  description = "Public indexer hostname, e.g. indexer.example.com"
}

variable "primary_region" {
  type        = string
  description = "Primary AWS region, e.g. us-east-1"
}

variable "secondary_region" {
  type        = string
  description = "Secondary (passive) AWS region, e.g. eu-west-1"

  validation {
    condition     = var.secondary_region != var.primary_region
    error_message = "secondary_region must differ from primary_region: geographic redundancy needs two regions."
  }
}

variable "primary_alb_dns_name" {
  type        = string
  description = "ALB DNS name of the indexer in the primary region"
}

variable "primary_alb_zone_id" {
  type        = string
  description = "Canonical hosted zone ID of the primary region ALB"
}

variable "secondary_alb_dns_name" {
  type        = string
  description = "ALB DNS name of the indexer in the secondary region"
}

variable "secondary_alb_zone_id" {
  type        = string
  description = "Canonical hosted zone ID of the secondary region ALB"
}

variable "health_check_path" {
  type        = string
  default     = "/health"
  description = "Path Route53 probes on the primary to decide failover"
}

variable "health_check_failure_threshold" {
  type        = number
  default     = 3
  description = "Consecutive failed Route53 checks before DNS switchover"
}

variable "health_check_interval_seconds" {
  type        = number
  default     = 30
  description = "Route53 health check interval (10 or 30 seconds)"

  validation {
    condition     = contains([10, 30], var.health_check_interval_seconds)
    error_message = "health_check_interval_seconds must be 10 or 30 (Route53 limits)."
  }
}

resource "aws_route53_health_check" "indexer_primary" {
  fqdn              = var.primary_alb_dns_name
  port              = 443
  type              = "HTTPS"
  resource_path     = var.health_check_path
  failure_threshold = var.health_check_failure_threshold
  request_interval  = var.health_check_interval_seconds

  tags = {
    Name    = "indexer-primary-${var.primary_region}"
    Service = "indexer"
    Role    = "primary"
  }
}

resource "aws_route53_record" "indexer_primary" {
  zone_id = var.hosted_zone_id
  name    = var.record_name
  type    = "A"

  failover_routing_policy {
    type = "PRIMARY"
  }

  set_identifier  = "indexer-primary-${var.primary_region}"
  health_check_id = aws_route53_health_check.indexer_primary.id

  alias {
    name                   = var.primary_alb_dns_name
    zone_id                = var.primary_alb_zone_id
    evaluate_target_health = true
  }
}

resource "aws_route53_record" "indexer_secondary" {
  zone_id = var.hosted_zone_id
  name    = var.record_name
  type    = "A"

  failover_routing_policy {
    type = "SECONDARY"
  }

  set_identifier = "indexer-secondary-${var.secondary_region}"

  alias {
    name                   = var.secondary_alb_dns_name
    zone_id                = var.secondary_alb_zone_id
    evaluate_target_health = true
  }
}

output "indexer_hostname" {
  value       = var.record_name
  description = "Hostname that fails over from primary to secondary region"
}

output "primary_health_check_id" {
  value       = aws_route53_health_check.indexer_primary.id
  description = "Route53 health check guarding the primary indexer record"
}
