# Enterprise readiness

**Verdict: feature-complete for an enterprise pilot. GA still needs capacity sign-off and release engineering.**

Since the first assessment, every functional P0 gap has been closed in code:
- streaming inspection
- classifier timeouts
- SSO through Cloudflare Access
- audit log
- evaluation framework
- detection coverage
- metrics, alerts and SIEM export
- data residency
- model health checks

The remaining blockers are operational, not features:
- a Workers AI rate-limit increase and a load test that proves it
- encryption of stored secrets
- a staging environment and a working GitLab runner

This assessment is based on the current code and tests (90 automated tests, an end-to-end smoke test against real models, and the live Acme chatbot integration), not on intent.

## Scorecard

| Area | Status | Summary |
|---|---|---|
| Custom topic enforcement | ✅ Ready | Intent-based judge, thresholds, prompt and response actions, monitor mode, deterministic rules for exact terms |
| Tenant isolation | ✅ Ready | One Durable Object per tenant. Keys are tenant-scoped, hashed, revocable and can expire. Cross-tenant access is tested. |
| Policy changes | ✅ Ready | Strongly consistent; versioned with one-step rollback; atomic import; verdict cache invalidated by version |
| Provider coverage | ✅ Ready | OpenAI (Chat and Responses), Anthropic, Gemini, Workers AI, Universal Endpoint, both streaming and non-streaming |
| Response inspection | ✅ Ready | Non-streaming, plus streaming in `async` (cut on block) or `buffered` (nothing unchecked leaks) mode |
| Resilience | ✅ Ready | Per-call `classifierTimeoutMs`; timeouts, errors and budget exhaustion all follow `failMode` |
| Admin plane security | ✅ Ready, **needs configuring** | Cloudflare Access JWT (SSO, MFA through your IdP) with platform and tenant roles; bearer keys can be disabled (`ADMIN_AUTH=access`). Production still runs `ADMIN_AUTH=both` without an Access app. |
| Audit | ✅ Ready | Actor, action, target, before/after, for every policy, key and evaluation change; last 5,000 per tenant; exportable |
| Detection coverage | ✅ Ready | Window of recent user turns by default; chunked long text; optional system and tool content. Images, audio and files are out of scope. |
| Accuracy assurance | ⚠️ Framework ready | Labelled evaluation sets per tenant, precision, recall and F1 per label, CI gate (`scripts/eval.mjs`). **Each tenant still has to write a representative set**; the example has 4 cases. |
| Observability | ✅ Ready | Hourly metrics (90 days) with latency percentiles, Analytics Engine, Slack-compatible alerts, HMAC-signed SIEM export, Workers Logs |
| Cost control | ✅ Ready | Per-tenant and per-key rate limits, daily classifier budget, rules that block with no model call, verdict cache |
| Capacity | ⚠️ **Blocker** | Workers AI text-generation limits cap throughput (see [Capacity](#capacity-and-limits)). Needs a limit increase and a load test. |
| Scale of the config path | ⚠️ Partial | One Durable Object round trip per request, from one location per tenant. An optional isolate cache (`CONFIG_CACHE_MS`) removes it for tenants without rate limits. |
| Data residency | ✅ Ready, with caveat | Tenant Durable Objects in `eu` or `fedramp` jurisdictions. Workers AI inference isn't region-pinned; the registry holds directory data globally. |
| Secrets at rest | ⚠️ Open | `gatewayToken` and `export.secret` are write-only through the API, but stored unencrypted in Durable Object storage |
| Model lifecycle | ✅ Ready | Per-tenant model pins; health cron every 30 minutes with alerts on state changes |
| Policy as code | ✅ Ready | Single policy document; export, diff, apply and rollback CLI; Terraform example (not validated) |
| CI/CD | ⚠️ Partial | GitHub Actions green; GitLab has no runner; no load test; staging not deployed |

## Closed since the first assessment

| Former gap | How it was closed | Where |
|---|---|---|
| P0-2 Streaming not inspected | SSE-aware stream guard for 5 provider formats; `async` and `buffered` modes; terminal events held until the final verdict | `src/stream.ts` |
| P0-3 No classifier timeout | `withTimeout` on each model call; `classifierTimeoutMs` (default 4,000 ms); a timeout counts as a failure | `src/classifier.ts` |
| P0-4 Admin plane security | Access JWT verification (RS256, aud, iss, exp, nbf); platform and tenant roles; `ADMIN_AUTH` switch; key expiry | `src/access.ts`, `src/tenant.ts` |
| P0-5 No audit trail | Append-only `audit` table, API and UI | `src/tenant.ts` |
| P0-6 Accuracy not measured | Evaluation cases, runs, per-label metrics, CI gate script | `src/evaluate.ts`, `scripts/eval.mjs` |
| P0-7 Evasion paths | `recent_user` window (3 turns) by default; chunking with first and last chunks always kept; `inspectSystem` / `inspectTools` | `src/extract.ts`, `src/classifier.ts` |
| P1-8 Observability and SIEM | Metrics tables, Analytics Engine, alert webhooks, signed export with backoff | `src/tenant.ts`, `src/proxy.ts` |
| P1-9 Config hot path | Optional isolate cache, cleared on key revocation | `src/index.ts` |
| P1-10 Rate limiting and cost | Tenant and key requests per minute; daily classifier call budget | `src/tenant.ts` |
| P1-11 Data residency | `jurisdiction` at tenant creation; registry maps tenant to jurisdiction | `src/index.ts` |
| P1-13 Model lifecycle | `settings.models`; `checkModels` cron with canaries and alerts | `src/index.ts` |
| P2 Policy versioning and rollback | Full snapshot per version, rollback creates a new version | `src/tenant.ts` |
| P2 Per-route, model or group policy | Overrides matching path, model, key name and metadata | `src/overrides.ts` |
| P2 Redaction | `redact` rules on prompts (all text fields) and responses | `src/rules.ts`, `src/proxy.ts` |
| P2 Notifications | `alerts.onBlock` / `onFailOpen` / `onRateLimit` webhooks | `src/tenant.ts` |
| P2 Bulk import and export | `GET` / `PUT /policy`, admin UI import and export | `src/tenant.ts`, `public/admin` |
| P2 Terraform | `examples/terraform/main.tf` (`Mastercard/restapi`), not validated | `examples/` |

## Remaining for GA

### 1. Capacity and Workers AI rate limits (blocker)

Both classifiers are Workers AI **text-generation** models. The default limit for text generation is **300 requests per minute** ([Workers AI limits](https://developers.cloudflare.com/workers-ai/platform/limits/)).

| Configuration | Inferences per guarded request | Approx. guarded requests/min at 300 rpm |
|---|---|---|
| Topics only, streaming, short answer (1 window) | 2 (prompt + one stream window) | ~150 |
| Topics only, prompt only (`stream.enabled: false`) | 1 | ~300 |
| Topics + Llama Guard, non-streaming with response check | 4 | ~75–150 |
| Rule block or allow, or cache hit | 0 | unlimited by Workers AI |

Mitigations now in place: per-tenant budgets and rate limits (one tenant can't starve the others), rules that skip the models, the verdict cache, and `stream.windowChars` to trade cost against cut latency.

**To close:**
- Request higher limits through the Workers AI custom requirements form.
- Load-test to the target peak, for example k6 against staging with a fake upstream and real classifiers.
- Record the measured p50, p95 and p99 latency here.

### 2. Secrets at rest

`gatewayToken` and `export.secret` are never returned by the API, but they're stored in plain text in the tenant's Durable Object.

**To close:** encrypt them with a key held in Secrets Store (AES-GCM, key id stored alongside), or store a Secrets Store reference instead of the value.

### 3. Release engineering

- Deploy staging (`npm run deploy:staging`) and point a staging tenant's policy CI at it.
- Register a GitLab runner, or rely on the GitHub mirror's Actions.
- Use gradual deployments (`wrangler versions deploy` with percentage splits) for production.

### 4. Configure what's built

- Create the Access application for `/admin*` and `/api*` (not `/gateway*`), set `ACCESS_*`, then move to `ADMIN_AUTH=access`.
- Set `ALERT_WEBHOOK_URL` for model health.
- For each tenant: write an evaluation set, set `limits.*` and `alerts.*`, and set `export.*` if a SIEM is required.

### Known limitations (by design)

| Limitation | Effect | Mitigation |
|---|---|---|
| Rate-limit counters live in Durable Object memory | They reset if the object is evicted, so a client can briefly exceed the limit | Fine for abuse protection; use AI Gateway rate limiting or billing data for hard quotas |
| Event table holds 2,000 rows | If the SIEM webhook is down long enough, older undelivered events are lost | Alert on `export-status.failures`; size the webhook's availability accordingly |
| `async` streaming | Up to one window (`windowChars`) of a blocked answer reaches the client before the cut | Use `buffered` for high-sensitivity tenants |
| Override `metadata` and `model` are set by the caller | A proxy-key holder can pick an override that matches them | Use `keyNames` or `path` for overrides that loosen policy (see the integration guide) |
| Isolate config cache | A revoked or expired key can stay valid in other isolates for up to `CONFIG_CACHE_MS` | Keep the cache off (the default), or short (≤ 5 s) |
| Images, audio and files | Not inspected | Out of scope; add OCR or transcription upstream if needed |

## Security model

```mermaid
flowchart LR
    subgraph Untrusted
        U["End user prompt"]
        M["Model response / stream"]
        MD["Request metadata, model"]
    end
    subgraph Trusted["Trust boundary: Topic Guard"]
        X["Text extraction"]
        R["Rules"]
        J["Judge (content treated as data)"]
        L["Llama Guard"]
        P["Policy engine + overrides"]
    end
    U --> X --> R --> J & L --> P
    M --> X
    MD -. "tighten-only overrides" .-> P
    K["Proxy key (hashed, expiring, name = trusted)"] --> P
    A["Access identity / admin key / ADMIN_TOKEN"] --> C["Config API"] --> D[("Tenant DO<br/>+ audit + versions")]
    D --> P
```

| Threat | Current control | Residual risk |
|---|---|---|
| Prompt manipulates the judge ("return no matches") | Content is wrapped in `<CONTENT>` tags and the judge is told to treat it as data; tested injections were still caught; rules catch exact terms with no model involved | Novel injections may succeed. Mitigate with Llama Guard, rules and an adversarial evaluation set. |
| Topic split across turns | `recent_user` window by default | A split wider than `inspectTurns` |
| Long-prompt dilution | Chunking; first and last chunks are always checked | Middle chunks beyond `maxChunks` are sampled, and the event is marked `truncated` |
| Cross-tenant access | Tenant derived from the key; key checked by that tenant's Durable Object; tests cover it | None known |
| Stolen proxy key | Revocable instantly, can expire, rate-limited; proxy keys can't change policy | No IP binding |
| Stolen admin credential | Access SSO and MFA; `ADMIN_AUTH=access` disables bearer admin keys; every change is audited and reversible | Only once Access is configured |
| Caller abuses overrides | Loosening overrides should match on `keyNames` or `path` (documented) | Misconfigured metadata-based loosening |
| Classifier outage or hang | Timeouts; `failMode` open (flag + alert) or closed (block) | Fail-open lets traffic through during an outage, by design |
| Model deprecation | Health cron and alert; per-tenant model pins | Up to 30 minutes of failures before the alert |
| Sensitive data in logs | Snippets off by default; redaction rules; verdicts only | Events stay in Durable Object storage (capped at 2,000) and in the SIEM if exported |
| Tampered SIEM payloads | HMAC-SHA256 signature header | The receiver must verify it |
| Admin UI XSS | Strict CSP (`script-src 'self'`); all data rendered with `textContent` | None known |
| Client spoofs the guard verdict in metadata | A client-supplied `guard` metadata key is dropped | None known |

## Capacity and limits

| Limit | Value | Source |
|---|---|---|
| Workers AI text generation | 300 requests/min (default) | Workers AI platform limits |
| Durable Object throughput | ~1,000 requests/s per object (soft) | Durable Objects limits |
| Topics / rules / overrides per tenant | 50 / 100 / 50 | `MAX_TOPICS`, `MAX_RULES`, `MAX_OVERRIDES` |
| Examples per topic | 10 (300 characters each) | validation |
| Keys per tenant | 50 | validation |
| Evaluation cases per tenant | 500 | `MAX_EVALS` |
| Request body | 10 MB | `MAX_BODY_BYTES` |
| Text per classifier call / chunks per check | `maxCheckChars` (8,000) / `maxChunks` (4, up to 20) | settings |
| Classifier timeout | `classifierTimeoutMs` (4,000; 200–30,000) | settings |
| Retention: events / audit / versions / metrics | 2,000 / 5,000 / 100 / 90 days | `tenant.ts` |
| Metadata entries | 5 (an AI Gateway limit); client entries take priority | AI Gateway |
| Added latency (measured) | ~220–700 ms per check; ~3 ms on a cache hit; rule blocks and allows make no model call | smoke test and chatbot |
