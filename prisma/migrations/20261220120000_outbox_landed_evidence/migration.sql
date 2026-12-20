ALTER TABLE chain_transactions
  ADD COLUMN IF NOT EXISTS landed_evidence_ledger INTEGER;
