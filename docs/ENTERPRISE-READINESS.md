# Enterprise readiness

**Verdict: pilot-ready, not enterprise GA.**

The core works and is tested:
- custom topics enforced in front of AI Gateway
- tenant isolation
- instant policy changes
- 49 automated tests
- an end-to-end smoke test against real models
- a live integration with the Acme chatbot

Before a production rollout for a large organisation, the gaps below need closing. They are listed in priority order and are based on the current code, not on intent.

## Scorecard

| Area | Status | Summary |
|---|---|---|
| Custom topic enforcement | ✅ Ready | Intent-based judge, thresholds, prompt and response actions, tested against injection attempts |
| Tenant isolation | ✅ Ready | One Durable Object per tenant. Keys are tenant-scoped, hashed and revocable. Cross-tenant access is tested. |
| Policy changes | ✅ Ready | Strongly consistent; the next request sees the change. Verdict cache is invalidated by config version. |
| Provider coverage | ✅ Ready | OpenAI (Chat and Responses), Anthropic, Gemini, Workers AI, Universal Endpoint |
| Response inspection | ⚠️ Partial | **Non-streaming only.** Streamed responses are not checked. |
| Capacity | ⚠️ Blocker | Workers AI text-generation rate limits cap throughput (see [Capacity](#capacity-and-limits)) |
| Resilience | ⚠️ Partial | Fail-open/closed works, but **classifier calls have no timeout** |
| Admin plane security | ⚠️ Partial | Static bearer keys; no SSO, MFA or IP restrictions; admin UI is internet-facing |
| Audit | ❌ Missing | No record of who changed which topic or setting |
| Detection coverage | ⚠️ Partial | Last user turn by default, long text clipped, no images or files |
| Accuracy assurance | ⚠️ Partial | Tested on about 20 prompts; no labelled evaluation set or precision/recall per topic |
| Observability | ⚠️ Partial | Per-tenant event log (last 2,000) and AI Gateway metadata; no SIEM export, metrics or alerts |
| Scale of the config path | ⚠️ Partial | One Durable Object round trip per request, from a single location per tenant |
| Data residency | ⚠️ Partial | No Durable Object jurisdiction and no pinned inference region |
| Secrets at rest | ⚠️ Partial | The tenant `gatewayToken` is stored in Durable Object storage unencrypted at the application level |
| Model lifecycle | ⚠️ Partial | Model IDs are pinned in vars; no health check or alert if a model is deprecated |
| CI/CD | ⚠️ Partial | GitHub Actions green; GitLab has no runner; no load test; staging not deployed |

## P0: blockers for enterprise GA

### 1. Capacity and Workers AI rate limits

Both classifiers are Workers AI **text-generation** models. The default limit for text generation is **300 requests per minute** ([Workers AI limits](https://developers.cloudflare.com/workers-ai/platform/limits/)).

| Configuration | Inferences per guarded request | Approx. guarded requests/min at 300 rpm |
|---|---|---|
| Topics only, streaming (prompt check only) | 1 | ~300 |
| Topics + Llama Guard, streaming | 2 | ~150 (or ~300 if the limit applies per model) |
| Topics + Llama Guard + response check | 4 | ~75–150 |

The verdict cache helps only with repeated identical text.

**To close:**
- Request higher limits through the Workers AI custom requirements form.
- Load-test to the target peak.
- Add a per-tenant budget, so one tenant can't exhaust the account's limit.
- Optionally skip the judge when a cheaper pre-filter finds no topic is plausible.

### 2. Streaming responses are not inspected

Most chat apps stream. Today the prompt is checked, but a streamed answer passes through unchecked (`x-guard-response-check: skipped-streaming`), so `responseAction` has no effect for those apps.

**To close:** buffer and classify streamed output in windows, for example every ~400 tokens and at end of stream. On a block, stop the stream and send a terminal error event. That needs an SSE-aware pass-through for each provider format.

### 3. Classifier calls have no timeout

`classify()` waits for Workers AI with no deadline. A slow inference holds the user's request open, and fail-open only applies to errors, not to hangs.

**To close:**
- Wrap each model call in an `AbortSignal.timeout()`, with a per-tenant setting such as 1,500 ms.
- Treat a timeout as a classifier error, so `failMode` applies.
- Expose a timeout counter.

### 4. Admin plane security

- Admin access uses static bearer tokens (the platform `ADMIN_TOKEN` and tenant admin keys).
- There is no SSO, MFA, session expiry or IP allowlist.
- `/admin/` and `/api/*` are reachable from the internet.

**To close:**
- Put **Cloudflare Access** in front of `/admin/*` and `/api/*`, leaving `/gateway/*` public for applications.
- Map Access identity and groups to platform-admin or tenant-admin roles.
- Keep keys for automation only.
- Add key expiry.

### 5. No audit trail

Topic, setting and key changes aren't recorded, which is a common compliance requirement (SOC 2, ISO 27001).

**To close:**
- Add an append-only `audit` table in each tenant's Durable Object recording actor, action, before and after, and time.
- Expose it through the API and UI.
- Export it with the events (see 8).

### 6. Accuracy is not measured

The judge was checked on about 20 hand-picked prompts plus 3 injection attempts. Enterprises will ask for precision and recall per topic.

**To close:**
- Build a labelled evaluation set for each tenant: positives, hard negatives such as "our finance team…", other languages, and adversarial phrasing.
- Run it in CI against `/test` and block releases or policy changes that regress beyond a threshold.

### 7. Detection coverage gaps (evasion paths)

| Gap | Effect | Fix |
|---|---|---|
| `inspectScope: last_user` by default | A topic split across turns can pass | Default to a window of the last N user turns |
| Text over `maxCheckChars` (8,000) is clipped, keeping head and tail | Content in the middle of a long prompt is unchecked | Classify in chunks and combine the verdicts |
| System and tool messages and tool results aren't checked | Agent and RAG content isn't inspected | An optional `inspect: ["user","tool","system"]` setting |
| Images, audio and files | Not inspected | Out of scope; document it, or add OCR and transcription later |
| Judge prompt injection | Resisted in testing, not guaranteed | Keep Llama Guard on for S14 and P1-style checks; add an adversarial set to the evaluation (see 6) |

## P1: needed for production at scale

8. **Observability and SIEM**
   - Events live only in the tenant's Durable Object, capped at 2,000.
   - Add Workers Analytics Engine metrics: requests, blocks, flags, fail-opens, timeouts and latency percentiles per tenant.
   - Add a Queue or R2 export, or Logpush from Workers Trace Events, for SIEMs.
   - Alert on fail-open rate and latency.
9. **Config hot path**
   - Every request makes one RPC to the tenant's Durable Object, which has a soft limit of about 1,000 req/s per object. The object lives in one location, near where it was first used.
   - Cache the config snapshot in the isolate for a few seconds and check its version, or replicate it to KV, keeping the Durable Object as the source of truth.
10. **Per-key rate limiting and cost control**
    - Use the Workers Rate Limiting binding per proxy key.
    - Cap classifier spend per tenant.
11. **Data residency**
    - Create tenant Durable Objects with a jurisdiction (`eu`, `us` or `fedramp`).
    - Document where Workers AI inference runs.
    - Optionally route classifier calls through an AI Gateway with logging off (`CLASSIFIER_GATEWAY_ID`).
12. **Secrets at rest**
    - Encrypt `gatewayToken` with a key held in Secrets Store, or reference Secrets Store entries instead of storing raw tokens.
13. **Model lifecycle**
    - Make guard and judge models configurable per tenant.
    - Run a scheduled health check (a Cron Trigger calling `/test` with canary prompts) and alert on 4xx/5xx or verdict drift.
    - This matters: `@cf/zai-org/glm-5.3-flash` was deprecated on 2026-11-20 and broke the demo chatbot's default route.
14. **Release engineering**
    - Deploy staging.
    - Register a GitLab runner, or mirror CI to GitHub.
    - Add a load test, for example k6 against staging with a fake upstream.
    - Use gradual deployments (`wrangler versions deploy` with percentage splits).

## P2: nice to have

- Policy versioning with one-click rollback of topics and settings
- Per-route or per-model policies, and per-user or per-group overrides from Access identity or metadata
- Redaction (replace the matched span) as an alternative to block
- Notify users and admins (webhook, Slack) on blocks
- Admin UI: bulk import and export, a test history, i18n
- Terraform or Pulumi resources for tenants and topics

## Security model

```mermaid
flowchart LR
    subgraph Untrusted
        U["End user prompt"]
        M["Model response"]
    end
    subgraph Trusted["Trust boundary: Topic Guard"]
        X["Text extraction"]
        J["Judge (content treated as data)"]
        L["Llama Guard"]
        P["Policy engine"]
    end
    U --> X --> J & L --> P
    M --> X
    K["Proxy key (tenant-scoped, hashed)"] --> P
    A["Admin key / ADMIN_TOKEN"] --> C["Config API"] --> D[("Tenant DO")]
    D --> P
```

| Threat | Current control | Residual risk |
|---|---|---|
| Prompt manipulates the judge ("return no matches") | Content is wrapped in `<CONTENT>` tags and the judge is told to treat it as data; tested injections were still caught | Novel injections may succeed. Mitigate with Llama Guard plus an adversarial evaluation set. |
| Cross-tenant access | Tenant is derived from the key; the key is checked by that tenant's Durable Object; integration tests cover it | None known |
| Stolen proxy key | Revocable instantly; proxy keys can't change policy | No expiry and no IP binding |
| Stolen admin credential | Revocable; the last admin key is protected from deletion | No SSO/MFA (P0-4); no audit (P0-5) |
| Classifier outage | `failMode` open (flag) or closed (block) | Hangs aren't covered until timeouts are added (P0-3) |
| Sensitive data in logs | Snippets are off by default; verdicts only | Events stay in Durable Object storage indefinitely (capped at 2,000) |
| Admin UI XSS | Strict CSP (`script-src 'self'`); all data rendered with `textContent` | None known |
| Client spoofs the guard verdict in metadata | A client-supplied `guard` metadata key is dropped | None known |

## Capacity and limits

| Limit | Value | Source |
|---|---|---|
| Workers AI text generation | 300 requests/min (default) | Workers AI platform limits |
| Durable Object throughput | ~1,000 requests/s per object (soft) | Durable Objects limits |
| Topics per tenant | 50 | `MAX_TOPICS` |
| Examples per topic | 10 (300 characters each) | validation |
| Request body | 10 MB | `MAX_BODY_BYTES` |
| Text checked per call | `maxCheckChars` (8,000 by default; up to 100,000) | settings |
| Event log | Last 2,000 per tenant | `EVENT_RETENTION` |
| Metadata entries | 5 (an AI Gateway limit); client entries take priority | AI Gateway |
| Added latency (measured) | ~220–700 ms per check; ~3 ms on a cache hit | smoke test and chatbot |
