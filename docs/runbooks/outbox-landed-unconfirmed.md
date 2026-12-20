# Outbox landed but unconfirmed

The `outbox_landed_unconfirmed` alert means the indexer stored an event for a chain transaction, but the RPC endpoint still returns `NOT_FOUND` for its hash. The row contains `landed_evidence_ledger`; the recovery worker will not expire it, resubmit its signed envelope, or fee-bump it while that evidence is present.

Check the transaction hash and evidence ledger against another Stellar RPC provider. Once `getTransaction` returns `SUCCESS` or `FAILED`, the normal recovery worker will apply the result and clear the alert when the row reaches a terminal state. Do not manually abandon or recreate the associated market or trade while confirmation is unresolved.
