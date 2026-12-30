import { sql } from 'drizzle-orm';
import { db, queryClient } from './index.js';

/**
 * Ensures all database tables, constraints, and indexes exist idempotently.
 */
export async function ensureSchema(): Promise<void> {
  // Serialize concurrent schema evolution (rolling deploys with multiple API
  // instances booting, or parallel test workers running seedDatabase()): every
  // statement below is idempotent, but catalog races (concurrent ADD CONSTRAINT /
  // CREATE TRIGGER) are not. A transaction-scoped advisory lock makes the whole
  // migration a single-writer critical section.
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('aegis_ensure_schema_v1'))`);

    await tx.execute(sql`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(120) NOT NULL,
      email VARCHAR(160) NOT NULL,
      -- ADR-011: nullable — OIDC-provisioned users arrive without a document
      -- number (collected via onboarding/complete — Phase 2 KYC). Local
      -- passwords are gone entirely: the IdP owns credentials.
      document_number VARCHAR(20),
      -- ADR-011: IdP subject (Keycloak sub) — unique when set.
      external_id VARCHAR(64),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_idx ON users (email);
    CREATE UNIQUE INDEX IF NOT EXISTS users_document_idx ON users (document_number);
    -- users_external_id_idx is created in the ADR-011 migration block BELOW:
    -- on an existing database the CREATE TABLE above is skipped, and the
    -- column only exists after the ALTER — the index must follow the column.

    CREATE TABLE IF NOT EXISTS accounts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      account_number VARCHAR(32) NOT NULL,
      currency VARCHAR(3) NOT NULL,
      account_type VARCHAR(24) NOT NULL,
      label VARCHAR(80) NOT NULL,
      balance_cents BIGINT NOT NULL DEFAULT 0,
      locked_balance_cents BIGINT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS accounts_number_currency_idx ON accounts (account_number, currency);
    CREATE INDEX IF NOT EXISTS accounts_user_id_idx ON accounts (user_id);

    CREATE TABLE IF NOT EXISTS ledger_transactions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      idempotency_key VARCHAR(128),
      category VARCHAR(32) NOT NULL,
      description VARCHAR(240) NOT NULL,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS ledger_tx_created_at_idx ON ledger_transactions (created_at);

    CREATE TABLE IF NOT EXISTS ledger_entries (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      transaction_id UUID NOT NULL REFERENCES ledger_transactions(id) ON DELETE CASCADE,
      account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
      direction VARCHAR(6) NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
      amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
      currency VARCHAR(3) NOT NULL,
      balance_after_cents BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS ledger_entries_account_idx ON ledger_entries (account_id, created_at);
    CREATE INDEX IF NOT EXISTS ledger_entries_tx_idx ON ledger_entries (transaction_id);

    CREATE TABLE IF NOT EXISTS idempotency_records (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      idempotency_key VARCHAR(128) NOT NULL,
      endpoint VARCHAR(120) NOT NULL,
      request_hash VARCHAR(64) NOT NULL,
      status_code INTEGER NOT NULL,
      response_body JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idempotency_user_key_idx ON idempotency_records (user_id, idempotency_key, endpoint);

    CREATE TABLE IF NOT EXISTS savings_vaults (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      backing_account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
      name VARCHAR(80) NOT NULL,
      product_type VARCHAR(40) NOT NULL,
      currency VARCHAR(3) NOT NULL,
      annual_rate_bps INTEGER NOT NULL,
      cdi_percentage INTEGER NOT NULL,
      principal_cents BIGINT NOT NULL DEFAULT 0,
      accrued_yield_cents BIGINT NOT NULL DEFAULT 0,
      simulated_days_elapsed INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS savings_vaults_user_idx ON savings_vaults (user_id);

    CREATE TABLE IF NOT EXISTS assets (
      symbol VARCHAR(12) PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      sector VARCHAR(60) NOT NULL,
      exchange VARCHAR(16) NOT NULL,
      currency VARCHAR(3) NOT NULL,
      current_price_cents BIGINT NOT NULL,
      open_price_cents BIGINT NOT NULL,
      high_price_cents BIGINT NOT NULL,
      low_price_cents BIGINT NOT NULL,
      volatility_bps INTEGER NOT NULL DEFAULT 120,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS portfolios (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      symbol VARCHAR(12) NOT NULL REFERENCES assets(symbol) ON DELETE RESTRICT,
      quantity INTEGER NOT NULL DEFAULT 0,
      locked_quantity INTEGER NOT NULL DEFAULT 0,
      average_price_cents BIGINT NOT NULL DEFAULT 0,
      realized_pnl_cents BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS portfolios_user_symbol_idx ON portfolios (user_id, symbol);

    CREATE TABLE IF NOT EXISTS trade_orders (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      symbol VARCHAR(12) NOT NULL REFERENCES assets(symbol) ON DELETE RESTRICT,
      side VARCHAR(4) NOT NULL,
      order_type VARCHAR(8) NOT NULL,
      quantity INTEGER NOT NULL,
      limit_price_cents BIGINT,
      executed_price_cents BIGINT,
      total_gross_cents BIGINT NOT NULL,
      fee_cents BIGINT NOT NULL,
      currency VARCHAR(3) NOT NULL,
      status VARCHAR(32) NOT NULL,
      ledger_transaction_id UUID REFERENCES ledger_transactions(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      executed_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS trade_orders_user_idx ON trade_orders (user_id, created_at);
    CREATE INDEX IF NOT EXISTS trade_orders_open_symbol_idx ON trade_orders (status, symbol);

    ALTER TABLE trade_orders ALTER COLUMN status TYPE VARCHAR(32);

    CREATE TABLE IF NOT EXISTS households (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(120) NOT NULL,
      tax_identifier VARCHAR(32),
      notes TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS households_name_idx ON households(name);

    CREATE TABLE IF NOT EXISTS household_members (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      household_id UUID NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role VARCHAR(32) NOT NULL,
      is_decision_maker BOOLEAN NOT NULL DEFAULT FALSE,
      include_in_rollup BOOLEAN NOT NULL DEFAULT TRUE,
      joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT household_user_unique UNIQUE (household_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS household_members_user_idx ON household_members(user_id);

    CREATE TABLE IF NOT EXISTS party_relationships (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      source_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      relationship_type VARCHAR(40) NOT NULL,
      reciprocal_type VARCHAR(40) NOT NULL,
      ownership_percentage_bps INTEGER NOT NULL DEFAULT 0,
      is_ubo BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT party_rel_unique UNIQUE (source_user_id, target_user_id, relationship_type)
    );
    CREATE INDEX IF NOT EXISTS party_rel_target_idx ON party_relationships(target_user_id);

    CREATE TABLE IF NOT EXISTS kyc_profiles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE UNIQUE,
      tier VARCHAR(24) NOT NULL DEFAULT 'TIER_2_STANDARD',
      status VARCHAR(16) NOT NULL DEFAULT 'VERIFIED',
      is_pep BOOLEAN NOT NULL DEFAULT FALSE,
      pep_category VARCHAR(32),
      pep_description TEXT,
      daily_transfer_limit_cents BIGINT NOT NULL DEFAULT 5000000,
      last_verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      next_review_due_at TIMESTAMPTZ NOT NULL,
      verified_by UUID REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS financial_account_roles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role_type VARCHAR(32) NOT NULL,
      can_trade BOOLEAN NOT NULL DEFAULT FALSE,
      can_withdraw BOOLEAN NOT NULL DEFAULT FALSE,
      added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT fin_acc_role_unique UNIQUE (account_id, user_id, role_type)
    );
    CREATE INDEX IF NOT EXISTS financial_acc_role_user_idx ON financial_account_roles(user_id);

    CREATE TABLE IF NOT EXISTS suitability_profiles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      risk_tier VARCHAR(24) NOT NULL,
      score INTEGER NOT NULL,
      horizon_months INTEGER NOT NULL,
      max_stock_concentration_bps INTEGER NOT NULL DEFAULT 2000,
      max_single_trade_cents BIGINT NOT NULL,
      questionnaire_answers JSONB NOT NULL,
      assessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS suitability_user_expires_idx ON suitability_profiles(user_id, expires_at);

    CREATE TABLE IF NOT EXISTS interaction_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      client_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      advisor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      channel VARCHAR(24) NOT NULL,
      subject VARCHAR(160) NOT NULL,
      notes TEXT NOT NULL,
      redacted_notes TEXT,
      confidentiality_level VARCHAR(20) NOT NULL DEFAULT 'STANDARD',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS interaction_logs_client_idx ON interaction_logs(client_id, created_at);

    CREATE TABLE IF NOT EXISTS person_life_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event_type VARCHAR(32) NOT NULL,
      title VARCHAR(120) NOT NULL,
      description TEXT,
      event_date TIMESTAMPTZ NOT NULL,
      financial_impact_cents BIGINT NOT NULL DEFAULT 0,
      requires_suitability_review BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS person_life_events_user_idx ON person_life_events(user_id, event_date);

    CREATE TABLE IF NOT EXISTS restricted_securities (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      symbol VARCHAR(12) NOT NULL REFERENCES assets(symbol) ON DELETE RESTRICT,
      restriction_type VARCHAR(24) NOT NULL,
      reason VARCHAR(40) NOT NULL,
      notes TEXT,
      effective_from TIMESTAMPTZ NOT NULL,
      effective_to TIMESTAMPTZ NOT NULL,
      added_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS restricted_symbol_active_idx ON restricted_securities(symbol, is_active);

    CREATE TABLE IF NOT EXISTS compliance_overrides (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id UUID NOT NULL REFERENCES trade_orders(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      override_type VARCHAR(32) NOT NULL,
      status VARCHAR(16) NOT NULL,
      risk_violation_reason TEXT NOT NULL,
      client_attestation_text TEXT,
      reviewer_id UUID REFERENCES users(id),
      reviewer_rationale TEXT,
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS compliance_overrides_status_idx ON compliance_overrides(status);
    CREATE INDEX IF NOT EXISTS compliance_overrides_order_idx ON compliance_overrides(order_id);

    CREATE TABLE IF NOT EXISTS compliance_audit_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      event_type VARCHAR(48) NOT NULL,
      user_id UUID REFERENCES users(id),
      operator_id UUID REFERENCES users(id),
      rule_evaluated VARCHAR(80) NOT NULL,
      decision VARCHAR(16) NOT NULL,
      payload_snapshot JSONB NOT NULL,
      record_hash VARCHAR(64) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS compliance_audit_created_idx ON compliance_audit_logs(created_at);
    CREATE INDEX IF NOT EXISTS compliance_audit_user_idx ON compliance_audit_logs(user_id);

    CREATE OR REPLACE VIEW view_household_net_worth AS
    WITH member_cash AS (
      SELECT 
        hm.household_id,
        hm.user_id,
        COALESCE(SUM(
          CASE 
            WHEN a.currency = 'BRL' THEN a.balance_cents
            WHEN a.currency = 'USD' THEN (a.balance_cents * 58000) / 10000
            WHEN a.currency = 'EUR' THEN (a.balance_cents * 62500) / 10000
            ELSE a.balance_cents
          END
        ), 0)::BIGINT AS total_cash_cents,
        COALESCE(SUM(
          CASE 
            WHEN a.currency = 'BRL' THEN a.locked_balance_cents
            WHEN a.currency = 'USD' THEN (a.locked_balance_cents * 58000) / 10000
            WHEN a.currency = 'EUR' THEN (a.locked_balance_cents * 62500) / 10000
            ELSE a.locked_balance_cents
          END
        ), 0)::BIGINT AS total_locked_cash_cents
      FROM household_members hm
      LEFT JOIN accounts a ON a.user_id = hm.user_id
      WHERE hm.include_in_rollup = TRUE
      GROUP BY hm.household_id, hm.user_id
    ),
    member_equities AS (
      SELECT
        hm.household_id,
        hm.user_id,
        COALESCE(SUM(p.quantity * ast.current_price_cents), 0)::BIGINT AS total_equity_cents
      FROM household_members hm
      LEFT JOIN portfolios p ON p.user_id = hm.user_id
      LEFT JOIN assets ast ON ast.symbol = p.symbol
      WHERE hm.include_in_rollup = TRUE
      GROUP BY hm.household_id, hm.user_id
    )
    SELECT 
      h.id AS household_id,
      h.name AS household_name,
      COUNT(DISTINCT hm.user_id) AS member_count,
      COALESCE(SUM(mc.total_cash_cents), 0)::BIGINT AS total_cash_cents,
      COALESCE(SUM(mc.total_locked_cash_cents), 0)::BIGINT AS total_locked_cash_cents,
      COALESCE(SUM(me.total_equity_cents), 0)::BIGINT AS total_equity_cents,
      (COALESCE(SUM(mc.total_cash_cents), 0) + COALESCE(SUM(me.total_equity_cents), 0))::BIGINT AS consolidated_net_worth_cents
    FROM households h
    LEFT JOIN household_members hm ON hm.household_id = h.id AND hm.include_in_rollup = TRUE
    LEFT JOIN member_cash mc ON mc.household_id = h.id AND mc.user_id = hm.user_id
    LEFT JOIN member_equities me ON me.household_id = h.id AND me.user_id = hm.user_id
    GROUP BY h.id, h.name;
  `);

  // ==========================================================================
  // ADR-005 — Storage-Layer Ledger Invariants (Phase 1 SOTA Hardening)
  //
  // Reference models for modern core banking (Formance 4-layer model, bitemporal
  // ledger patterns) require the invariants to be enforced by the STORAGE layer,
  // not only by application code — because a migration script, an admin tool or
  // a bug in a second service will eventually write outside the app boundary:
  //
  //   1. sum-to-zero per currency per transaction (DEFERRED constraint trigger
  //      verified at COMMIT — entries stream in one row at a time)
  //   2. append-only postings (BEFORE UPDATE/DELETE/TRUNCATE rejection triggers);
  //      corrections are REVERSAL postings, never edits
  //   3. cross-currency postings structurally impossible (composite FK on
  //      (account_id, currency) -> accounts(id, currency))
  //   4. at most one reversal per original transaction (partial unique index)
  //
  // Production ops path (documented scale/hardening item, ADR-010): revoke
  // UPDATE/DELETE on the ledger tables from the application role and grant
  // INSERT/SELECT only, so a compromised service cannot disable the triggers
  // themselves.
  // ==========================================================================
    await tx.execute(sql`
    -- (4) Reversal support: a REVERSAL transaction links to the original it offsets
    ALTER TABLE ledger_transactions ADD COLUMN IF NOT EXISTS reverses_id UUID REFERENCES ledger_transactions(id);
    CREATE UNIQUE INDEX IF NOT EXISTS ledger_tx_one_reversal_idx
      ON ledger_transactions (reverses_id) WHERE reverses_id IS NOT NULL;

    -- (3) Composite currency FK: an entry's currency must equal its account's currency
    CREATE UNIQUE INDEX IF NOT EXISTS accounts_id_currency_uq ON accounts (id, currency);
    DO $do$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ledger_entries_account_currency_fkm') THEN
        ALTER TABLE ledger_entries
          ADD CONSTRAINT ledger_entries_account_currency_fkm
          FOREIGN KEY (account_id, currency) REFERENCES accounts (id, currency);
      END IF;
    END
    $do$;

    -- (1) Deferred sum-to-zero invariant, verified per currency at COMMIT time
    CREATE OR REPLACE FUNCTION aegis_assert_tx_balanced() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
    DECLARE
      bad_currency VARCHAR(3);
    BEGIN
      SELECT currency INTO bad_currency
      FROM ledger_entries
      WHERE transaction_id = NEW.transaction_id
      GROUP BY currency
      HAVING SUM(CASE WHEN direction = 'DEBIT' THEN amount_cents ELSE -amount_cents END) <> 0
      LIMIT 1;

      IF FOUND THEN
        RAISE EXCEPTION 'Ledger transaction % is unbalanced in %: SUM(DEBIT) must equal SUM(CREDIT) (ADR-005 storage-layer invariant)',
          NEW.transaction_id, bad_currency
          USING ERRCODE = '23514';
      END IF;
      RETURN NULL;
    END
    $fn$;

    DROP TRIGGER IF EXISTS ledger_entries_balanced ON ledger_entries;
    CREATE CONSTRAINT TRIGGER ledger_entries_balanced
      AFTER INSERT ON ledger_entries
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW
      EXECUTE FUNCTION aegis_assert_tx_balanced();

    -- (1b) A committed transaction header must own at least one entry
    CREATE OR REPLACE FUNCTION aegis_assert_tx_has_entries() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
    DECLARE
      entry_count INTEGER;
    BEGIN
      SELECT count(*) INTO entry_count FROM ledger_entries WHERE transaction_id = NEW.id;
      IF entry_count < 1 THEN
        RAISE EXCEPTION 'Ledger transaction % committed with zero entries (ADR-005 storage-layer invariant)', NEW.id
          USING ERRCODE = '23514';
      END IF;
      RETURN NULL;
    END
    $fn$;

    DROP TRIGGER IF EXISTS ledger_tx_has_entries ON ledger_transactions;
    CREATE CONSTRAINT TRIGGER ledger_tx_has_entries
      AFTER INSERT ON ledger_transactions
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW
      EXECUTE FUNCTION aegis_assert_tx_has_entries();

    -- (2) Append-only postings: history is never edited. Correct mistakes by
    --     posting a REVERSAL transaction (see domain/ledger/reverse-ledger-transaction.ts).
    CREATE OR REPLACE FUNCTION aegis_reject_ledger_mutation() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
    BEGIN
      RAISE EXCEPTION 'Aegis ledger is append-only: % on % is forbidden — correct mistakes by posting a REVERSAL transaction (ADR-005)',
        TG_OP, TG_TABLE_NAME
        USING ERRCODE = '23514';
    END
    $fn$;

    DROP TRIGGER IF EXISTS ledger_tx_no_update ON ledger_transactions;
    CREATE TRIGGER ledger_tx_no_update BEFORE UPDATE ON ledger_transactions
      FOR EACH ROW EXECUTE FUNCTION aegis_reject_ledger_mutation();

    DROP TRIGGER IF EXISTS ledger_tx_no_delete ON ledger_transactions;
    CREATE TRIGGER ledger_tx_no_delete BEFORE DELETE ON ledger_transactions
      FOR EACH ROW EXECUTE FUNCTION aegis_reject_ledger_mutation();

    DROP TRIGGER IF EXISTS ledger_tx_no_truncate ON ledger_transactions;
    CREATE TRIGGER ledger_tx_no_truncate BEFORE TRUNCATE ON ledger_transactions
      FOR EACH STATEMENT EXECUTE FUNCTION aegis_reject_ledger_mutation();

    DROP TRIGGER IF EXISTS ledger_entries_no_update ON ledger_entries;
    CREATE TRIGGER ledger_entries_no_update BEFORE UPDATE ON ledger_entries
      FOR EACH ROW EXECUTE FUNCTION aegis_reject_ledger_mutation();

    DROP TRIGGER IF EXISTS ledger_entries_no_delete ON ledger_entries;
CREATE TRIGGER ledger_entries_no_delete BEFORE DELETE ON ledger_entries
      FOR EACH ROW EXECUTE FUNCTION aegis_reject_ledger_mutation();

    DROP TRIGGER IF EXISTS ledger_entries_no_truncate ON ledger_entries;
    CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON ledger_entries
      FOR EACH STATEMENT EXECUTE FUNCTION aegis_reject_ledger_mutation();

    -- ADR-011: the legacy jti blocklist is retired — OIDC session revocation
    -- is the IdP's job (end-session / token lifetime). Drop where present.
    DROP TABLE IF EXISTS revoked_jtis;
  `);

    // ==========================================================================
    // ADR-006 — Bi-Temporal Ledger Timestamps & Reconciliation Breaks
    //
    // Every posting carries two independent time axes:
    //   effective_at — when the movement economically took place (value date)
    //   recorded_at  — when the system learned about it (knowledge time)
    // This answers "what was the balance on date X as we believed it then?" and
    // lets late-arriving corrections land in the cut-off where they belong.
    // Existing rows receive NOW() for both columns (semantic caveat documented
    // in ADR-006: pre-ADR-006 history has no backdated effective dates).
    // ==========================================================================
    await tx.execute(sql`
    ALTER TABLE ledger_transactions ADD COLUMN IF NOT EXISTS effective_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    ALTER TABLE ledger_transactions ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    CREATE INDEX IF NOT EXISTS ledger_tx_effective_at_idx ON ledger_transactions (effective_at);

    CREATE TABLE IF NOT EXISTS reconciliation_breaks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id UUID REFERENCES accounts(id) ON DELETE CASCADE,
      currency VARCHAR(3),
      check_type VARCHAR(32) NOT NULL,
      expected_balance_cents BIGINT NOT NULL,
      folded_balance_cents BIGINT NOT NULL,
      delta_cents BIGINT NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'OPEN',
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      resolved_at TIMESTAMPTZ,
      resolution_note TEXT
    );
    CREATE INDEX IF NOT EXISTS reconciliation_breaks_status_idx ON reconciliation_breaks (status);

    CREATE TABLE IF NOT EXISTS outbox_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      event_type VARCHAR(64) NOT NULL,
      aggregate_type VARCHAR(32) NOT NULL,
      aggregate_id UUID,
      payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      published_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS outbox_events_unpublished_idx ON outbox_events (created_at) WHERE published_at IS NULL;

    -- ADR-014 Phase 2a: PIX keys (money-rail addressing). Globally unique per
    -- key_value (BACEN rule: one key, one owner); deactivation via status
    -- preserves ownership history. New table => CREATE IF NOT EXISTS suffices
    -- (no ALTER section needed).
    CREATE TABLE IF NOT EXISTS pix_keys (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      account_id UUID REFERENCES accounts(id) ON DELETE SET NULL,
      key_type VARCHAR(16) NOT NULL,
      key_value VARCHAR(77) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS pix_keys_value_idx ON pix_keys (key_value);
    CREATE INDEX IF NOT EXISTS pix_keys_user_id_idx ON pix_keys (user_id);
  `);

  // ADR-007: compliance hold expiry + guarded order state machine history
  await tx.execute(sql`
    ALTER TABLE trade_orders ADD COLUMN IF NOT EXISTS hold_expires_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS trade_orders_pending_hold_expiry_idx
      ON trade_orders (hold_expires_at)
      WHERE status = 'PENDING_COMPLIANCE_APPROVAL';

    CREATE TABLE IF NOT EXISTS order_status_history (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id UUID NOT NULL REFERENCES trade_orders(id) ON DELETE CASCADE,
      from_status VARCHAR(32),
      to_status VARCHAR(32) NOT NULL,
      event_source VARCHAR(24) NOT NULL,
      triggered_by_user_id UUID REFERENCES users(id),
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS order_status_history_order_idx ON order_status_history (order_id, created_at);

    -- Append-only transition history (same immutability philosophy as the ledger, ADR-005)
    CREATE OR REPLACE FUNCTION aegis_reject_order_history_mutation() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
    BEGIN
      RAISE EXCEPTION 'Aegis order status history is append-only: % on % is forbidden (ADR-007)',
        TG_OP, TG_TABLE_NAME
        USING ERRCODE = '23514';
    END
    $fn$;

    DROP TRIGGER IF EXISTS order_history_no_update ON order_status_history;
    CREATE TRIGGER order_history_no_update BEFORE UPDATE ON order_status_history
      FOR EACH ROW EXECUTE FUNCTION aegis_reject_order_history_mutation();

    DROP TRIGGER IF EXISTS order_history_no_delete ON order_status_history;
    CREATE TRIGGER order_history_no_delete BEFORE DELETE ON order_status_history
      FOR EACH ROW EXECUTE FUNCTION aegis_reject_order_history_mutation();

    DROP TRIGGER IF EXISTS order_history_no_truncate ON order_status_history;
    CREATE TRIGGER order_history_no_truncate BEFORE TRUNCATE ON order_status_history
      FOR EACH STATEMENT EXECUTE FUNCTION aegis_reject_order_history_mutation();
  `);

    // ==========================================================================
    // ADR-009 — Tamper-Evident Hash Chain (columns on ledger_transactions)
    //
    // seq_no = monotonic insertion order (assigned under the advisory chain lock
    // in postLedgerTransaction); prev_hash/record_hash link every posting
    // SHA-256 chain-style. verify-chain.ts pinpoints forged/reordered rows.
    // Legacy rows keep NULL hashes (skipped, counted) — their integrity is
    // still enforced by the ADR-005 append-only + zero-sum triggers.
    // ==========================================================================
    await tx.execute(sql`
    ALTER TABLE ledger_transactions ADD COLUMN IF NOT EXISTS seq_no BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE ledger_transactions ADD COLUMN IF NOT EXISTS prev_hash VARCHAR(64);
    ALTER TABLE ledger_transactions ADD COLUMN IF NOT EXISTS record_hash VARCHAR(64);
  `);

  // ==========================================================================
  // ADR-011 — OIDC Identity (Keycloak) + legacy auth retirement
  //
  // users converges on the IdP-linked shape, idempotently:
  //   external_id — the IdP subject (Keycloak `sub`), the stable link between
  //                 the OIDC identity and the bank profile (unique when set)
  //   document_number becomes NULLABLE: OIDC-provisioned users arrive without
  //                 it (collected via onboarding/complete — Phase 2 KYC)
  //   password_hash / role are DROPPED: local credentials and the legacy
  //                 staff-role column retire with the legacy auth path — the
  //                 IdP owns credentials; realm_access carries roles
  // ==========================================================================
  await tx.execute(sql`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS external_id VARCHAR(64);
    ALTER TABLE users ALTER COLUMN document_number DROP NOT NULL;
    ALTER TABLE users DROP COLUMN IF EXISTS password_hash;
    ALTER TABLE users DROP COLUMN IF EXISTS role;
    CREATE UNIQUE INDEX IF NOT EXISTS users_external_id_idx ON users (external_id);
  `);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  ensureSchema()
    .then(async () => {
      console.log('✅ Database schema applied successfully.');
      await queryClient.end();
    })
    .catch(async (err) => {
      console.error('❌ Failed to apply database schema:', err);
      await queryClient.end();
      process.exit(1);
    });
}
