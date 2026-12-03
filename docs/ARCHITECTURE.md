# Architecture

## Components

```mermaid
flowchart TB
    subgraph Worker["aig-topic-guard Worker"]
        R["Router (src/index.ts)"]
        AU["Auth: ADMIN_TOKEN, tgk_ keys (src/auth.ts)"]
        PX["Proxy (src/proxy.ts)"]
        EX["Extractors (src/extract.ts)"]
        CL["Classifier (src/classifier.ts)"]
        PO["Policy (src/policy.ts)"]
        API["Admin API"]
        UI["Static admin UI (public/admin)"]
    end
    subgraph State["Durable Objects (SQLite)"]
        TC[("TenantConfig ×N<br/>meta · topics · keys · events")]
        TR[("TenantRegistry ×1<br/>tenant list")]
    end
    WAI["Workers AI<br/>llama-guard-3-8b<br/>llama-3.1-8b-instruct-fast"]
    CA[("Cache API<br/>verdict cache")]
    AIG["AI Gateway"]

    R --> AU
    R --> PX --> EX
    PX --> CL --> WAI
    CL <--> CA
    PX --> PO
    PX --> AIG
    R --> API --> TC
    API --> TR
    PX <-->|"authorizeProxy · logEvents"| TC
    R --> UI
```

| Route | Handler | Auth |
|---|---|---|
| `/gateway/*` | Proxy | Proxy or admin key (`x-guard-key`, or a `tgk_` bearer / `x-api-key`) |
| `/api/*` | Admin API | `ADMIN_TOKEN` or the tenant admin key |
| `/admin/*` | Static assets | none (the UI asks for a key) |
| `/healthz` | Health | none |

## Request lifecycle

```mermaid
flowchart TD
    A["POST /gateway/<rest>"] --> B{"guard key valid?<br/>(DO: authorizeProxy)"}
    B -- no --> B1["401"]
    B -- yes --> C{"POST + JSON?"}
    C -- no --> C1["pass through<br/>guard=skipped"]
    C -- yes --> D["extractPrompt()<br/>last_user or all_user"]
    D --> E["classify(prompt)<br/>Llama Guard ∥ judge<br/>(cache by config version)"]
    E --> F["decide()"]
    F -- block --> F1["403 prompt_blocked<br/>log event"]
    F -- "allow / flag" --> G["forward to AI Gateway<br/>+ cf-aig-metadata guard=…"]
    G --> H{"checkResponses and<br/>non-streaming JSON 2xx?"}
    H -- no --> H1["stream / return as is<br/>x-guard-response-check=skipped-*"]
    H -- yes --> I["extractResponse()<br/>classify(response, promptContext)"]
    I --> J["decide()"]
    J -- block --> J1["403 response_blocked"]
    J -- "allow / flag" --> K["return response<br/>+ x-guard-* headers"]
```

## Decision logic

```mermaid
flowchart TD
    S["Classifier result"] --> LG{"Llama Guard unsafe?"}
    LG -- yes --> LGA["for each S-code:<br/>action = categories[code][direction]"]
    S --> TP{"judge matches?"}
    TP -- yes --> TPA["for each match:<br/>topic enabled and confidence ≥ threshold<br/>→ action = prompt/responseAction"]
    LGA & TPA --> RS["reasons (ignore dropped)"]
    RS --> X{"any block?"}
    X -- yes --> BLOCK["block"]
    X -- no --> Y{"any reason?"}
    Y -- yes --> FLAG["flag"]
    Y -- no --> ALLOW["allow"]
    S --> ER{"classifier error?"}
    ER -- "yes, failMode=closed" --> BLOCK
    ER -- "yes, failMode=open" --> FLAG
```

## Classifiers

| | Llama Guard 3 8B | Topic judge (Llama 3.1 8B Instruct fast) |
|---|---|---|
| Input (prompt) | `[{user: text}]` | System prompt listing topics `T1..Tn` with descriptions and examples; the user message is `<CONTENT>text</CONTENT>` |
| Input (response) | `[{user: prompt}, {assistant: reply}]` | Same, with response-specific intent rules (a refusal isn't a match) |
| Output | `safe`, or `unsafe\nS1,S10` | JSON `{"matches":[{"id":"T1","confidence":0.9}]}` |
| Parsing | Strict first line; unknown codes dropped | Tolerant: object or string, single quotes, labels or ids; confidence clamped to 0–1 |
| Settings | `temperature 0`, `max_tokens 32` | `temperature 0`, `json_object`, `max_tokens 40 + 20·n` |
| Skipped when | `llamaGuard.enabled = false`, or every category is `ignore` for this direction | `judge.enabled = false`, or no enabled topic has a non-ignore action for this direction |

Both run with `Promise.allSettled`. One failing doesn't discard the other's result.

## Data model (TenantConfig Durable Object)

```mermaid
erDiagram
    META {
        text k PK "tenant_id, created_at, version, settings(json)"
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
        int id PK
        int ts
        text action "allow | flag | block"
        text data "GuardEvent json"
    }
```

- **`version`:** incremented on every settings or topic write. It's part of the verdict cache key, so cached verdicts can never outlive a policy change.
- **Snapshot cache:** the Durable Object keeps the parsed snapshot in memory and drops it on write.
- **Retention:** events are trimmed to the last 2,000 rows on each insert.
- **Registry:** a single `TenantRegistry` object lists tenants for the platform admin. Tenant data is never stored there.

## Keys and auth

```mermaid
sequenceDiagram
    participant C as Client
    participant W as Worker
    participant T as TenantConfig(tenant)
    C->>W: x-guard-key: tgk_acme-chat_<43 chars>
    W->>W: parseKey → tenant = acme-chat (no lookup)
    W->>T: authorizeProxy(sha256(key))
    T->>T: SELECT role FROM keys WHERE hash = ?
    T-->>W: snapshot (or null → 401)
```

- **Routing:** the tenant is encoded in the key, so a request goes straight to the right Durable Object without a global lookup.
- **Storage:** only SHA-256 hashes are stored; the plaintext key is returned once at creation.
- **Platform token:** `ADMIN_TOKEN` is compared in constant time (via digests) and must be at least 16 characters.

## Caching

| Cache | Key | Where | Notes |
|---|---|---|---|
| Verdict | `sha256(version, direction, models, promptContext, text)` | Cache API (`caches.default`) | `cacheTtlSeconds` (300 by default). Works on the custom domain and service-binding paths; not on workers.dev. Results with errors are never cached. |
| Config snapshot | n/a | Durable Object memory | Dropped on any write |

## Failure modes

| Failure | Behaviour |
|---|---|
| Workers AI error on either classifier | Recorded in `errors[]`. Fail-open: flag and forward. Fail-closed: 403 `guard_unavailable`. |
| Workers AI slow | **Not handled yet.** The request waits (see readiness P0-3). |
| Judge returns unparseable output | Treated as a classifier error |
| Tenant Durable Object unavailable | Proxy returns 401 (authorization fails) |
| Event logging fails | Logged (`log_failed`); never affects the response (`waitUntil`) |
| AI Gateway or provider error | Passed through unchanged; no response check |
| Invalid JSON body | Fail-open: forwarded with `guard=unparsed`. Fail-closed: 400. |

## Deployment topology

```mermaid
flowchart LR
    subgraph Zone["ksanthoshkumar.com (Enterprise zone)"]
        CD1["topic-guard.ksanthoshkumar.com<br/>custom domain"]
        CD2["chat.ksanthoshkumar.com"]
    end
    CD1 --> TGW["Worker aig-topic-guard"]
    CD2 --> CPW["Worker chat-proxy"] --> CBW["Worker chat-backend"]
    CBW -->|"service binding GUARD"| TGW
    TGW --> DOs[("TenantConfig / TenantRegistry")]
    TGW --> WAI["Workers AI"]
    TGW --> GW["AI Gateway chat-aifw · default · …"]
```
