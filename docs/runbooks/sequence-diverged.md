# SEQUENCE_DIVERGED

## Trigger
`withSourceAccount` threw `ChainError` with code `SEQUENCE_DIVERGED` (and raised a `CRITICAL` `sequence_diverged` ops alert) during a `BAD_SEQUENCE` resync.

## Cause
The Redis sequence cache (`seq:<net>:<account>`) is ahead of the RPC account sequence, **and** the transactional outbox (`chain_transactions`) still has `SIGNED`, `SUBMITTED`, or `PENDING` rows with `sequence > rpcSeq` whose `maxTime` has not yet passed the latest ledger close time (or whose `maxTime` is `NULL`). Lowering the cache while those envelopes can still land would risk reusing a sequence number.

## Response
1. **Wait for `maxTime` to pass** if the pending outbox rows have `maxTime` set. Once the latest ledger `closeTime > maxTime`, the outbox recovery worker will expire any unlanded envelopes and the next `BAD_SEQUENCE` resync will automatically lower the cache.
2. **Inspect the outbox** for the affected `source` account (`SELECT id, status, sequence, max_time, hash FROM chain_transactions WHERE source = '<account>' AND status IN ('SIGNED', 'SUBMITTED', 'PENDING')`).
3. **If a row has `maxTime IS NULL`** and you have verified on-chain/RPC that it will never land, transition it to `EXPIRED` or `FAILED` via the outbox admin console before retrying.
# Outbox resubmit rejections

When recovery receives an RPC `ERROR` for a stored signed envelope, inspect the
row's `error` and recovery counters before taking action:

- `txInsufficientFee` with ledger close time before `maxTime` moves the row to
  `SUBMITTED` and requests the normal fee-bump path. Check `bumpAttempts` and
  `feeBumpHashes` on the next recovery pass.
- `txBadSeq` becomes terminal only after a source-account-locked sequence
  resync proves the sequence was consumed and RPC retention includes
  `submitLedger`. Otherwise the row stays in flight for another recovery pass.
- Other rejected codes remain parked in flight. Review the decoded code and
  RPC state before intervening; the worker intentionally leaves uncertain
  outcomes unresolved.
- `txTooEarly` is parked. It does not prove that the envelope expired.

`rejected`, `parked`, and `bumpRequested` in `RecoveryStats` distinguish these
outcomes from ordinary submission retries.
