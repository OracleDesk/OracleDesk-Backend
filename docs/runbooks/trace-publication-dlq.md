# Trace publication dead-letter queue

`FAILED` publications are listed at `GET /admin/trace-publications` and include their failure code, failure time, attempts, and requeue count. Filter by `failureClass` when narrowing the queue. `GET /admin/trace-publications/:id` shows the publication and its trace details.

Use `POST /admin/trace-publications/:id/requeue` after correcting the underlying issue. The endpoint requires step-up authentication and records an admin audit event. Requeues are capped by `TRACE_PUBLISH_MAX_REQUEUES` (default 3), reset retry attempts, and return the row to the worker state machine so on-chain duplicate checks run. `POST /admin/trace-publications/requeue` accepts `failureClass`, `lastError`, `failedAfter`, and `limit` (maximum 100) for a batch; skipped rows include a reason code.

Use `POST /admin/trace-publications/:id/abandon` with a 3–500 character `reason` only after deciding the trace should never be published. `ABANDONED` is terminal and is excluded from backlog alerts and health checks.

The `trace_publication_failed` ops alert groups failures by class. Agent registration failures are critical because new publications may also fail. The `trace_publications` health probe is non-critical and degrades when the count exceeds `TRACE_PUBLISH_FAILED_WARN` (default 10) or the oldest failure is over 24 hours old.
