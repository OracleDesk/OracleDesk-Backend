# Pinned Document and Trace Format Specification

OracleDesk pins verifiable artefacts to IPFS:
1. **Question Documents**: committed on-chain through `market_core.agent_create_market(question_hash, meta_uri, ...)`
2. **Reasoning Traces**: committed on-chain through `reasoning_registry.publish_trace(trace_hash, ipfs_cid, ...)`

---

## 1. Versioning Policy

Every pinned document includes explicit metadata:
- `schemaVersion`: an integer version number (e.g. `1` for TraceDocV1, `2` for QuestionDocV2).
- `kind`: document discriminator (e.g. `'oracledesk.trace'`, `'oracledesk.question'`, `'oracledesk.trace.enc'`).

Any semantic change, added required field, or removed field bumps `schemaVersion`.
Legacy unversioned documents are permanently identified as `schemaVersion: 0` in API responses and continue to verify by their exact sha256 byte hash.

---

## 2. Canonical JSON Serialization

To ensure consistent cryptographic hashing across different runtimes and languages, OracleDesk follows strict JSON canonicalization:
1. Object keys are sorted lexicographically (UTF-8 code units) at every level.
2. No unnecessary whitespace is added (`separators=(',', ':')`).
3. Floating point numbers use standard shortest round-trip formatting.
4. Optional fields are explicitly set to `null` rather than omitted, preserving identical key sets across all code paths.
5. Strict checks reject `undefined`, functions, symbols, `Date` objects, and non-finite numbers (`NaN`, `Infinity`).

> [!IMPORTANT]
> Verifiers must check hashes against the **raw fetched bytes** from IPFS, rather than parsing and re-serializing the JSON. Re-serializing in other languages or engines can cause float or unicode differences.

---

## 3. Reasoning Trace Document (v1)

JSON Schema URL: `https://api.oracledesk.io/api/v1/schemas/trace/v1.json`

```json
{
  "schemaVersion": 1,
  "kind": "oracledesk.trace",
  "traceId": "11111111-1111-1111-1111-111111111111",
  "agentType": "MARKET_MAKER",
  "decisionType": "MARKET_CREATION",
  "action": "create_market",
  "market": {
    "backendId": "22222222-2222-2222-2222-222222222222",
    "onChainId": "0"
  },
  "probabilityEstimate": 0.65,
  "marketProbability": 0.5,
  "edge": 0.15,
  "confidenceInterval": {
    "lower": 0.55,
    "upper": 0.75
  },
  "sourcesUsed": [
    {
      "source": "FRED",
      "weight": 0.8,
      "signal": "Federal funds futures imply 25bps cut",
      "rawValue": 0.75
    }
  ],
  "betFraction": null,
  "betSizeUsdc": null,
  "hedgeConditions": [
    "CPI YoY exceeds 3.0%"
  ],
  "agentWallet": null,
  "createdAt": "2026-10-17T00:00:00.000Z"
}
```

---

## 4. Confidential Trace Envelope (`oracledesk.trace.enc` v1)

When `TRACE_CONFIDENTIAL=true`, full traces are encrypted with XChaCha20-Poly1305 before pinning.

```json
{
  "kind": "oracledesk.trace.enc",
  "schemaVersion": 1,
  "alg": "XChaCha20-Poly1305",
  "kid": "kek-2026-10",
  "plaintextHash": "89b51fa16ce70...",
  "public": {
    "traceId": "11111111-1111-1111-1111-111111111111",
    "agentType": "MARKET_MAKER",
    "decisionType": "MARKET_CREATION",
    "market": {
      "backendId": "22222222-2222-2222-2222-222222222222",
      "onChainId": "0"
    },
    "probabilityEstimate": 0.65,
    "marketProbability": 0.5,
    "edge": 0.15,
    "previewSources": [
      {
        "source": "FRED",
        "weight": 0.8,
        "signal": "Federal funds futures imply 25bps cut",
        "rawValue": 0.75
      }
    ],
    "createdAt": "2026-10-17T00:00:00.000Z"
  },
  "nonce": "<base64 24 bytes>",
  "ciphertext": "<base64 ciphertext and 16-byte Poly1305 tag>"
}
```

- **AEAD Associated Data**: Canonical JSON bytes of the envelope excluding `nonce` and `ciphertext`.
- **Public Verifiability**:
  1. The on-chain `trace_hash` in `reasoning_registry` equals `sha256(pinned_bytes)` (the canonical envelope bytes).
  2. Entitled users unwrap the per-trace data key and decrypt the ciphertext to verify `sha256(plaintext) === envelope.plaintextHash`.

---

## 5. Question Document (v2)

JSON Schema URL: `https://api.oracledesk.io/api/v1/schemas/question/v2.json`

```json
{
  "schemaVersion": 2,
  "kind": "oracledesk.question",
  "question": "Will the Federal Reserve cut the target policy rate by 25bps or more at the Dec 2026 FOMC meeting?",
  "category": "FED",
  "contractCategory": "Macro",
  "closeTime": 1798761600,
  "resolutionSource": "FRED",
  "resolutionSpecHash": "a1b2c3d4...",
  "backendMarketId": "22222222-2222-2222-2222-222222222222"
}
```

## Pin lifecycle (#328)

Every document pinned to the provider is recorded in `ipfs_pins`, and every use of it by a market question or a
reasoning trace in `ipfs_pin_refs`.

| Reference state | Meaning |
|---|---|
| `CANDIDATE` | Pinned for an owner that is not on chain yet. |
| `ANCHORED` | The owner is on chain (`onChainMarketId` / `onChainTraceId` set). The CID is never unpinned. |
| `RELEASED` | The owner never reached the chain and is past the grace period. |

- `pinJson(doc, name, { owner })` computes the canonical bytes and CID, records the pin and a reference, and calls
  the provider only if the CID is not already `PINNED`. Identical bytes pinned twice add a second reference.
- Dry-run never pins: `prepareMarketCommitment` computes the CID locally (`cidForBytes`). A live creation pins once,
  after the creation attempt has been claimed and discovery found nothing on chain.
- References become `ANCHORED` in `linkLandedMarket`, `handleTracePublishOutcome`, the trace publication worker and
  the indexer's `TracePublished` projection. The GC job repeats this for any owner already on chain, so a missed hook
  cannot cause an unpin.
- Published documents without a trace row (transparency reports) use the `DOCUMENT` owner kind: anchored when
  published, never released automatically.
- The GC job unpins a CID only when all of its references are `RELEASED` (or it has none and is older than the grace
  period). A pin requested again while an unpin is in flight sets `repinRequested`; the GC restores it from the content
  store after the unpin completes.

## Governance verdict and the sale policy (#438)

`trace_verdict` on the reasoning registry (#306) tags a published trace
`Valid`, `HashMismatch`, `Flagged(reason)` or `AgentRevokedAfter(ledger)`. The
backend mirrors this in `ReasoningTrace.verdict` (backend spelling:
`VALID | HASH_MISMATCH | FLAGGED | AGENT_REVOKED_AFTER | UNKNOWN`) and refreshes
it through `getFreshTraceVerdict`.

`src/services/trace-sale-policy.ts` decides, from a verdict no older than
`TRACE_SALE_VERDICT_MAX_AGE_SECS`, whether a trace may still be sold or served
as premium content: `VALID` sells, `HASH_MISMATCH`/`FLAGGED`/`AGENT_REVOKED_AFTER`
refuse by default (409/451/451), and `UNKNOWN` sells for a trace not yet
published but refuses (503) for a published one unless `onUnavailable:
"sell_unverified"` is configured. `TRACE_SALE_POLICY` accepts the same JSON
shape as the x402 service's `X402_VERDICT_POLICY` (including its `Flagged`-style
tag spellings), so one policy blob can configure both services.

A refused trace's preview carries `sale: { status: "BLOCKED", reason, verdict }`
with no per-trace price or x402 requirements; the daily pass price stays
(`dailyPassCoversTrace: false`) because the pass is global. Existing holders
still see the trace marked `withdrawn: true`, but `GET /traces/:id/key`
refuses to release the data key (`451 TRACE_WITHDRAWN` for `FLAGGED`/
`AGENT_REVOKED_AFTER`, `409 TRACE_HASH_MISMATCH` for `HASH_MISMATCH`).
`POST /traces/:id/unlock` always records the pass payment even for a refused
trace (the USDC transfer has already landed) but issues no entitlement token.

## Trace document families

Backend traces use the `oracledesk.trace` discriminator and the backend v1/v2
schemas. agentd v2 traces use `oracledesk.agentd.trace`; older agentd v2
documents without `kind` are recognized from the `agent`, `reasoning`, and
`timestamp` shape. Consumers must classify by discriminator and shape because
both families use `schemaVersion: 2`. The backend schema endpoint publishes
both families separately.

Backend v2 decision-backed trades include `decisionBacking` with the treasury decision hash and the frozen collateral, minimum shares, limit price, and ledger deadline. The registry records the hash with `publish_decision_trace`; the treasury consumes the matching trace atomically through `agent_buy_traced` or `agent_sell_traced`.
