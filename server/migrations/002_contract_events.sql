-- Migration 002: Contract events and indexer cursors
-- Stores Horizon contract events and persists paging cursors per contract.
-- Idempotent: uses IF NOT EXISTS throughout.

CREATE TABLE IF NOT EXISTS contract_events (
    event_id TEXT PRIMARY KEY,
    contract_id TEXT NOT NULL,
    ledger BIGINT NOT NULL,
    tx_hash TEXT NOT NULL,
    topic JSONB NOT NULL DEFAULT '[]'::jsonb,
    value JSONB NOT NULL DEFAULT '{}'::jsonb,
    observed_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_contract_events_contract_id
    ON contract_events (contract_id);

CREATE INDEX IF NOT EXISTS idx_contract_events_ledger
    ON contract_events (ledger);

CREATE INDEX IF NOT EXISTS idx_contract_events_observed_at
    ON contract_events (observed_at);

CREATE TABLE IF NOT EXISTS indexer_cursors (
    contract_id TEXT PRIMARY KEY,
    cursor TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Schema versioning for contract events (BE-67).
-- Adds schema_version to contract_events, backfills existing rows to 1,
-- and creates a holding table for events with unknown schema versions.
-- Idempotent: safe to run repeatedly.

ALTER TABLE contract_events
    ADD COLUMN IF NOT EXISTS schema_version INTEGER NOT NULL DEFAULT 1;

-- Backfill any pre-existing rows that may have been inserted before the
-- column existed (or with a NULL/zero value) to schema_version = 1.
UPDATE contract_events
    SET schema_version = 1
    WHERE schema_version IS NULL OR schema_version = 0;

CREATE INDEX IF NOT EXISTS idx_contract_events_schema_version
    ON contract_events (schema_version);

-- Holding table for events whose schema_version is not recognized by the
-- indexer. Rows are parked here for manual review instead of crashing the
-- indexer or being silently dropped.
CREATE TABLE IF NOT EXISTS contract_events_holding (
    id BIGSERIAL PRIMARY KEY,
    event_id TEXT NOT NULL,
    contract_id TEXT NOT NULL,
    ledger BIGINT NOT NULL,
    tx_hash TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    topic JSONB NOT NULL DEFAULT '[]'::jsonb,
    value JSONB NOT NULL DEFAULT '{}'::jsonb,
    observed_at TIMESTAMPTZ NOT NULL,
    reason TEXT NOT NULL DEFAULT 'unknown_schema_version',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (event_id, schema_version)
);

CREATE INDEX IF NOT EXISTS idx_contract_events_holding_schema_version
    ON contract_events_holding (schema_version);

CREATE INDEX IF NOT EXISTS idx_contract_events_holding_contract_id
    ON contract_events_holding (contract_id);