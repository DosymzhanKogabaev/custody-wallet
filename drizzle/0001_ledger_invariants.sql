-- Ledger invariants enforced by PostgreSQL itself, so a bug in application code
-- cannot commit an unbalanced or rewritten ledger. The app checks the same rules
-- first to return clear errors; these triggers are the backstop.

-- 1. Every ledger transaction sums to zero and touches a single asset.
--    Deferred to COMMIT, because the entries of one transaction are inserted one by one.
CREATE FUNCTION ledger_transaction_must_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  total numeric;
  asset_count integer;
BEGIN
  SELECT COALESCE(SUM(e.amount), 0), COUNT(DISTINCT a.asset_id)
    INTO total, asset_count
    FROM ledger_entries e
    JOIN ledger_accounts a ON a.id = e.account_id
   WHERE e.transaction_id = NEW.transaction_id;

  IF total <> 0 THEN
    RAISE EXCEPTION 'ledger transaction % does not balance (sum %)', NEW.transaction_id, total
      USING ERRCODE = 'P0001', CONSTRAINT = 'ledger_transaction_balanced';
  END IF;
  IF asset_count > 1 THEN
    RAISE EXCEPTION 'ledger transaction % mixes % assets', NEW.transaction_id, asset_count
      USING ERRCODE = 'P0001', CONSTRAINT = 'ledger_transaction_single_asset';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_entries_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_transaction_must_balance();
--> statement-breakpoint

-- 2. History is append-only: corrections are new transactions, never edits.
--    Row triggers do not fire on TRUNCATE, so the application role must not be
--    granted TRUNCATE in production (tests use it to reset state).
CREATE FUNCTION ledger_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'P0001';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_append_only();
--> statement-breakpoint
CREATE TRIGGER ledger_transactions_append_only
  BEFORE UPDATE OR DELETE ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION ledger_append_only();
