# Architecture

## Components

```mermaid
flowchart TB
    subgraph Worker["aig-topic-guard Worker"]
        R["Router + admin API (src/index.ts)"]
        AU["Auth: ADMIN_TOKEN, tgk_ keys (auth.ts)<br/>Cloudflare Access JWT (access.ts)"]
        PX["Proxy (proxy.ts)"]
        OV["Overrides (overrides.ts)"]
        EX["Extractors (extract.ts)"]
        GD["checkText (guard.ts)"]
        RU["Rules: keywords / regex (rules.ts)"]
        CL["Classifiers (classifier.ts)"]
        PO["Policy + monitor (policy.ts)"]
        ST["Stream guard (stream.ts)"]
        EV["Evaluations (evaluate.ts)"]
        UI["Static admin UI (public/admin)"]
    end
    subgraph State["Durable Objects (SQLite)"]
        TC[("TenantConfig ×N<br/>meta · topics · keys · events · audit<br/>versions · metrics · usage · evals")]
        TR[("TenantRegistry ×1<br/>tenant directory · model health")]
    end
    WAI["Workers AI<br/>llama-guard-3-8b<br/>llama-3.1-8b-instruct-fast"]
    CA[("Cache API<br/>verdict cache")]
    AE[("Analytics Engine<br/>topic_guard")]
    AIG["AI Gateway"]
    HOOK["Webhooks<br/>alerts · SIEM export"]
    CRON["Cron */30<br/>checkModels"]

    R --> AU
    R --> PX --> OV
    PX --> EX
    PX --> GD --> RU
    GD --> CL --> WAI
    CL <--> CA
    GD --> PO
    PX --> ST --> GD
    PX --> AIG
    PX --> AE
    R --> EV --> GD
    PX <-->|"authorizeProxy · record"| TC
    R --> TC
    R --> TR
    TC -->|"alarm / alerts"| HOOK
    CRON --> TR
    R --> UI
```

| Route | Handler | Auth |
|---|---|---|
| `/gateway/*` | Proxy | Proxy or admin key (`x-guard-key`, or a `tgk_` bearer / `x-api-key`) |
| `/api/tenants`, `/api/health/models[/run]` | Platform admin API | `ADMIN_TOKEN`, or an Access identity in `ACCESS_PLATFORM_ADMINS` |
| `/api/tenants/:id/*` | Tenant admin API | Platform admin, the tenant's admin key, or an Access identity in `settings.adminEmails` |
| `/api/me`, `/api/templates` | Identity and templates | Any admin credential |
| `/admin/*` | Static assets | none (the UI signs in with a key or through Access) |
| `/healthz` | Health | none |

Tenant admin API resources: `settings`, `topics[/:label]`, `rules`, `overrides`, `keys[/:id]`, `events`, `stats`, `metrics`, `audit`, `versions[/:v[/rollback]]`, `policy`, `export-status`, `evals[/run]`, `test`.

## Request lifecycle

```mermaid
flowchart TD
    A["POST /gateway/<rest>"] --> B{"guard key valid?<br/>(DO: authorizeProxy)"}
    B -- no --> B1["401"]
    B -- "rate limited" --> B2["429 + retry-after"]
    B -- yes --> C{"POST + JSON?"}
    C -- no --> C1["pass through<br/>guard=skipped"]
    C -- yes --> OV["applyOverrides()<br/>path · model · key name · metadata"]
    OV --> RD["redact rules → rewrite body"]
    RD --> D["selectPromptText()<br/>last / recent / all user turns<br/>+ system / tools if enabled"]
    D --> E["checkText(prompt)<br/>rules → Llama Guard ∥ judge<br/>chunked, with timeouts, cached"]
    E --> F["decide() + monitor"]
    F -- block --> F1["403 prompt_blocked"]
    F -- "allow / flag" --> G["forward to AI Gateway<br/>+ cf-aig-metadata guard=…"]
    G --> H{"response type"}
    H -- "SSE and stream.enabled" --> S["stream guard<br/>windowed checks<br/>cut with error event on block"]
    H -- "JSON 2xx and checkResponses" --> I["checkText(response, promptContext)"]
    H -- "other / disabled" --> H1["return as is"]
    I --> J["decide()"]
    J -- block --> J1["403 response_blocked"]
    J -- "allow / flag" --> K["return (redacted) response<br/>+ x-guard-* headers"]
    F1 & J1 & K & S --> L["record(): events, metrics, usage,<br/>alerts → tenant DO · Analytics Engine"]
```

`record()` runs in `waitUntil` and never delays or changes the response. The stream guard's pump is driven by the response body itself, not by `waitUntil`, so a slow client applies backpressure instead of buffering the whole stream.

## Decision logic

```mermaid
flowchart TD
    T["Text"] --> RU{"rules"}
    RU -- "block rule" --> BLOCK
    RU -- "allow rule (no block)" --> NOAI["skip models"]
    RU -- "flag / redact / none" --> S["Classifier result"]
    S --> LG{"Llama Guard unsafe?"}
    LG -- yes --> LGA["for each S-code:<br/>action = categories[code][direction]"]
    S --> TP{"judge matches?"}
    TP -- yes --> TPA["for each match:<br/>topic enabled and confidence ≥ threshold<br/>→ action = prompt/responseAction"]
    LGA & TPA & RU --> RS["reasons (ignore dropped)"]
    NOAI --> RS
    RS --> MON{"monitor?<br/>tenant · override · topic"}
    MON -- "yes: block → flag,<br/>wouldBlock = true" --> X
    MON -- no --> X{"any block?"}
    X -- yes --> BLOCK["block"]
    X -- no --> Y{"any reason?"}
    Y -- yes --> FLAG["flag"]
    Y -- no --> ALLOW["allow"]
    S --> ER{"error, timeout<br/>or budget spent?"}
    ER -- "failMode=closed" --> BLOCK
    ER -- "failMode=open" --> FLAG
```

## Classifiers

| | Llama Guard 3 8B | Topic judge (Llama 3.1 8B Instruct fast) |
|---|---|---|
| Purpose | Fixed safety taxonomy S1–S14 | **Your** topics. Workers AI ignores custom categories in Llama Guard, so the judge is the only component that enforces them. |
| Input (prompt) | `[{user: text}]` | System prompt listing topics `T1..Tn` with descriptions and examples; the user message is `<CONTENT>text</CONTENT>` |
| Input (response) | `[{user: prompt}, {assistant: reply}]` | Same, with response-specific intent rules (a refusal isn't a match) |
| Output | `safe`, or `unsafe\nS1,S10` | JSON `{"matches":[{"id":"T1","confidence":0.9}]}` |
| Parsing | Strict first line; unknown codes dropped | Tolerant: object or string, single quotes, labels or ids; confidence clamped to 0–1 |
| Settings | `temperature 0`, `max_tokens 32` | `temperature 0`, `json_object`, `max_tokens 40 + 20·n` |
| Skipped when | `llamaGuard.enabled = false`, or every category is `ignore` for this direction | `judge.enabled = false`, or no enabled topic has a non-ignore action for this direction |
| Model | `GUARD_MODEL` var, or `settings.models.guard` | `JUDGE_MODEL` var, or `settings.models.judge` |

- **Parallel and independent:** both run under `Promise.allSettled`, so one failing doesn't discard the other's result.
- **Deadline:** each call is wrapped in a `classifierTimeoutMs` deadline. A timeout is recorded as an error, so `failMode` applies.
- **Long text:** text longer than `maxCheckChars` is split into chunks, and each chunk is classified. The verdicts are merged: the union of matches, keeping the highest confidence per topic. Beyond `maxChunks`, evenly spaced chunks are checked, always including the first and last, and the result is marked `truncated`.
- **Budget:** when the tenant's daily classifier budget is spent, classification is skipped with a `skipReason` error and `failMode` applies.
- **Routing:** with `CLASSIFIER_GATEWAY_ID` set, classifier calls go through that AI Gateway.

## Data model

### TenantConfig (one per tenant, optionally in a jurisdiction)

```mermaid
erDiagram
    META {
        text k PK "tenant_id, version, settings, rules, overrides, export cursor, last eval"
        text v
    }
    TOPICS {
        text label PK
        int position
        text data "Topic json"
    }
    KEYS {
        text id PK
        text hash UK "sha256(key)"
        text role "admin | proxy"
        text name
        text prefix
        int created_at
        int last_used_at "touched at most once per minute"
    }
    EVENTS {
        int id PK "export cursor"
        int ts
        text action "allow | flag | block"
        text data "GuardEvent json"
    }
    AUDIT {
        int id PK
        int ts
        text actor "platform-token | key:name | access:email"
        text action
        text target
        text detail "before / after json"
    }
    VERSIONS {
        int version PK
        int ts
        text actor
        text summary
        text data "full policy snapshot"
    }
    METRICS {
        int hour PK
        text direction PK
        text action PK
        int count
        int failed
        int would_block
        int latency_sum
        text buckets "latency histogram"
    }
    METRIC_REASONS {
        int hour PK
        text reason PK
        int count
    }
    USAGE {
        text day PK "UTC date"
        int requests
        int calls "classifier calls (budget)"
        int throttled
    }
    EVALS {
        int id PK
        text data "EvalCase json"
    }
```

| Table | Retention |
|---|---|
| `events` | Last 2,000 |
| `audit` | Last 5,000 |
| `versions` | Last 100 |
| `metrics`, `metric_reasons` | 90 days |
| `evals` | Up to 500 cases |

- **`version`:** incremented on every policy write: settings, topics, rules, overrides, import or rollback. It's part of the verdict cache key, so cached verdicts can never outlive a policy change. Each version stores a full snapshot, so rollback is a copy, not a replay.
- **Snapshot cache:** the Durable Object keeps the parsed snapshot in memory and drops it on write.
- **Rate limits:** one-minute fixed-window counters in Durable Object memory, keyed `tenant` and `key:<id>`. They reset if the object is evicted, which is acceptable for abuse protection but not for billing.
- **Export:** a Durable Object alarm sends events after the export cursor to the tenant's webhook, in HMAC-signed batches of up to 500, with exponential backoff on failure.

### TenantRegistry (one per platform)

`tenants(id, name, created_at, jurisdiction, admin_emails, models)` and `health(model, role, ok, checked_at, last_ok_at, latency_ms, detail)`.

The registry is used to list tenants, find a tenant's jurisdiction and its Access admins, and collect the set of models to health-check. It never holds policy, keys or events.

## Keys and auth

```mermaid
sequenceDiagram
    participant C as Client
    participant W as Worker
    participant G as TenantRegistry
    participant T as TenantConfig(tenant)
    C->>W: x-guard-key: tgk_acme-chat_<43 chars>
    W->>W: parseKey → tenant = acme-chat
    W->>G: jurisdictionOf(acme-chat) (once per isolate)
    W->>T: authorizeProxy(sha256(key))
    T->>T: key lookup, rate-limit windows, budget
    T-->>W: snapshot + key + throttle + budgetExceeded (or null → 401)
```

- **Routing:** the tenant is encoded in the key, so a request goes straight to the right Durable Object. The jurisdiction lookup is cached per isolate.
- **Storage:** only SHA-256 hashes are stored; the plaintext key is returned once at creation.
- **Platform token:** `ADMIN_TOKEN` is compared in constant time (via digests) and must be at least 16 characters.
- **Access:** with `ADMIN_AUTH=access|both`, the `Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie is verified (RS256 against the team's certs, cached for an hour; checks audience, issuer, expiry and `nbf`). The email then maps to platform admin (`ACCESS_PLATFORM_ADMINS`) or tenant admin (`settings.adminEmails`, via the registry). `ADMIN_AUTH=access` disables bearer admin credentials. Proxy keys are unaffected.

## Caching

| Cache | Key | Where | Notes |
|---|---|---|---|
| Verdict | `sha256(version, applied overrides, direction, models, promptContext, text)` | Cache API (`caches.default`) | `cacheTtlSeconds` (300 by default). Works on the custom domain and service-binding paths; not on workers.dev. Results with errors are never cached. |
| Config snapshot | n/a | Durable Object memory | Dropped on any write |
| Isolate config | key hash | Worker isolate memory | Off by default (`CONFIG_CACHE_MS=0`). Saves the Durable Object round trip for hot keys. Tenants with rate limits are never cached, so limits are always enforced. Revoking a key clears the cache in the isolate that handled the revocation; other isolates may honour it for up to `CONFIG_CACHE_MS`. |
| Jurisdiction | tenant id | Worker isolate memory | A tenant's jurisdiction never changes |
| Access certs | team domain | Worker isolate memory | 1 hour; refetched on an unknown `kid` |

## Failure modes

| Failure | Behaviour |
|---|---|
| Workers AI error on either classifier | Recorded in `errors[]`. Fail-open: flag and forward. Fail-closed: 403 `guard_unavailable`. |
| Workers AI slow | Each call is cut at `classifierTimeoutMs` and treated as an error (see above) |
| Daily classifier budget spent | Classification is skipped; `failMode` applies until 00:00 UTC |
| Judge returns unparseable output | Treated as a classifier error |
| Model deprecated (HTTP 410) | Treated as a classifier error. The 30-minute health cron alerts `ALERT_WEBHOOK_URL`. Repin with `settings.models.*` or the platform vars. |
| Tenant Durable Object unavailable | Proxy returns 401 (authorization fails) |
| Event logging, metrics or alerts fail | Logged (`log_failed`, `alert_failed`); never affects the response |
| SIEM webhook down | Events stay queued behind the export cursor, with backoff up to one hour. Undelivered events are lost if more than 2,000 new events push them out of the table. |
| Classifier error mid-stream | `failMode` applies: open lets the stream continue (flagged); closed cuts it with `guard_unavailable` |
| AI Gateway or provider error | Passed through unchanged; no response check |
| Invalid JSON body | Fail-open: forwarded with `guard=unparsed`. Fail-closed: 400. |

## Deployment topology

```mermaid
flowchart LR
    subgraph Zone["ksanthoshkumar.com (Enterprise zone)"]
        CD1["topic-guard.ksanthoshkumar.com<br/>custom domain"]
        CD2["chat.ksanthoshkumar.com"]
    end
    ACC["Cloudflare Access<br/>(optional, /admin + /api)"] -.-> CD1
    CD1 --> TGW["Worker aig-topic-guard"]
    CD2 --> CPW["Worker chat-proxy"] --> CBW["Worker chat-backend"]
    CBW -->|"service binding GUARD"| TGW
    TGW --> DOs[("TenantConfig (default / eu / fedramp)<br/>TenantRegistry")]
    TGW --> WAI["Workers AI"]
    TGW --> GW["AI Gateway chat-aifw · default · …"]
    TGW --> AE[("Analytics Engine")]
    CRON["Cron */30"] --> TGW
```

| Binding / var | Purpose |
|---|---|
| `AI` | Workers AI (classifiers) |
| `TENANT`, `REGISTRY` | Durable Objects |
| `ANALYTICS` | Analytics Engine dataset `topic_guard` (`topic_guard_staging` in staging) |
| `ASSETS` | Admin UI |
| `GUARD_MODEL`, `JUDGE_MODEL` | Default classifier models |
| `UPSTREAM_BASE`, `GATEWAY_ACCOUNT_ID`, `DEFAULT_GATEWAY_ID` | Where requests are forwarded |
| `CLASSIFIER_GATEWAY_ID` | Optional gateway for classifier calls |
| `ADMIN_AUTH`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ACCESS_PLATFORM_ADMINS` | Admin authentication |
| `CONFIG_CACHE_MS` | Isolate config cache |
| `ALERT_WEBHOOK_URL` | Platform alerts (model health) |
| `ADMIN_TOKEN` (secret) | Platform admin bearer token |
