# Integration guide

This guide takes an application from "calls AI Gateway directly" to "calls AI Gateway through Topic Guard". The guard keeps AI Gateway's URL layout, so most integrations change only the base URL and add one header.

- [1. Concepts](#1-concepts)
- [2. Onboard a tenant](#2-onboard-a-tenant)
- [3. Choose an integration pattern](#3-choose-an-integration-pattern)
- [4. Handle guard responses](#4-handle-guard-responses)
- [5. Write and tune topics](#5-write-and-tune-topics)
- [6. Rules, overrides and monitor mode](#6-rules-overrides-and-monitor-mode)
- [7. Streaming responses](#7-streaming-responses)
- [8. Policy as code, versions and evaluations](#8-policy-as-code-versions-and-evaluations)
- [9. Observe, alert and export](#9-observe-alert-and-export)
- [10. Admin access, rate limits and data residency](#10-admin-access-rate-limits-and-data-residency)
- [11. Rollout checklist](#11-rollout-checklist)
- [12. Worked example: the Acme chatbot](#12-worked-example-the-acme-chatbot)

---

## 1. Concepts

| Term | Meaning |
|---|---|
| **Tenant** | An isolated policy domain (team, app or customer) with its own topics, Llama Guard policy, target AI Gateway, keys and event log |
| **Platform admin** | Holder of `ADMIN_TOKEN`. Creates and deletes tenants and can administer any tenant. |
| **Admin key** | `tgk_<tenant>_…` with role `admin`. Manages one tenant: topics, settings, keys, events. Can also call the proxy, which is useful for testing. |
| **Proxy key** | `tgk_<tenant>_…` with role `proxy`. Can only call `/gateway/*`. Give this key to applications. Keys can be created with an expiry (`POST /keys` with `expiresInDays`, 1–3650); expired keys are rejected with 401. |
| **Topic** | A label plus a description of user intent, with a threshold and a prompt and response action |
| **Action** | `block` (403, provider not called), `flag` (forward and tag), or `ignore` |

```mermaid
flowchart TB
    PA["Platform admin<br/>(ADMIN_TOKEN)"] -->|creates| T1["Tenant: acme-chat"]
    PA -->|creates| T2["Tenant: hr-assistant"]
    T1 --- K1A["admin key"] & K1P["proxy key(s)"]
    T1 --- P1["topics + Llama Guard policy<br/>+ settings"]
    T1 -->|forwards to| G1["AI Gateway: chat-aifw"]
    T2 --- K2P["proxy key(s)"]
    T2 -->|forwards to| G2["AI Gateway: hr-gw"]
    App1["Chat app"] -->|proxy key| T1
    App2["HR bot"] -->|proxy key| T2
```

## 2. Onboard a tenant

### 2.1 Create the tenant (platform admin)

```sh
GUARD=https://topic-guard.ksanthoshkumar.com

curl -s $GUARD/api/tenants -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"id":"acme-chat","name":"Acme chatbot","gatewayId":"chat-aifw"}'
```

The response contains `adminKey` and `proxyKey`. **They are shown only once.** Store them in your secrets manager. Tenant IDs are 3–40 characters: lowercase letters, digits and hyphens.

Optional fields at creation:

| Field | Effect |
|---|---|
| `jurisdiction` | `""` (default), `"eu"` or `"fedramp"`. The tenant's Durable Object (config, keys, events, audit) is created in that jurisdiction. It can't be changed later; to move a tenant, export its policy and import it into a new tenant. |

> **Tip:** to start from a known-good policy, create the tenant, then import a policy file with `PUT /api/tenants/:id/policy` (see [section 8](#8-policy-as-code-versions-and-evaluations)).

### 2.2 Configure settings (tenant admin)

```sh
curl -s -X PATCH $GUARD/api/tenants/acme-chat/settings \
  -H "Authorization: Bearer $ADMIN_KEY" -H 'content-type: application/json' \
  -d '{
    "mode": "monitor",
    "failMode": "open",
    "classifierTimeoutMs": 2500,
    "inspectScope": "recent_user",
    "llamaGuard": { "enabled": false },
    "limits": { "requestsPerMinute": 600, "keyRequestsPerMinute": 300, "dailyClassifierCalls": 200000 },
    "blockMessage": "Acme AI policy does not allow this topic."
  }'
```

`PATCH` merges nested objects, so `{"limits":{"requestsPerMinute":600}}` leaves the other limits as they are. Every change creates a new policy version (see [section 8](#8-policy-as-code-versions-and-evaluations)).

**Enforcement**

| Setting | Default | Notes |
|---|---|---|
| `mode` | `enforce` | `monitor` never blocks. Anything that would have blocked is forwarded as a flag, the response carries `x-guard-would-block: true`, and AI Gateway metadata reads `guard: "monitor:<reasons>"`. Use it to pilot a policy on live traffic. Monitor mode can also be set per topic (`topic.monitor`) and per override. |
| `failMode` | `open` | `open`: if a classifier errors, times out or the daily budget is spent, the request goes through and is flagged. `closed`: it is blocked with `guard_unavailable`. |
| `classifierTimeoutMs` | 4000 | Deadline for each classifier call (200–30,000). A timeout counts as a classifier failure, so `failMode` applies. |
| `blockMessage` | generic | Returned in `error.message` on a block |

**Classifiers**

| Setting | Default | Notes |
|---|---|---|
| `judge.enabled` | `true` | Master switch for the custom-topic judge. When `false`, topics are kept but not evaluated and no judge calls are made (a kill switch, or Llama Guard-only mode). If both classifiers are off, only rules run. |
| `llamaGuard.enabled` | `true` | Turn this off if the target gateway already runs AI Gateway Guardrails, so S1–S14 isn't checked twice |
| `llamaGuard.categories` | S1, S3, S4, S9, S11 block; others flag | Per category: `{ "prompt": "block", "response": "flag" }` |
| `models.guard` / `models.judge` | platform default | Pin a different Workers AI model per tenant (for example after a model deprecation). Empty uses the platform vars. |
| `cacheTtlSeconds` | 300 | Reuse the verdict for identical text. Invalidated on any config change. |

**What is inspected**

| Setting | Default | Notes |
|---|---|---|
| `inspectScope` | `recent_user` (new tenants) | `last_user`, `recent_user` (the last `inspectTurns` user turns) or `all_user`. A window catches a topic split across turns. Tenants created before this setting existed keep `last_user` until changed. |
| `inspectTurns` | 3 | Turns for `recent_user` (1–50) |
| `inspectSystem` | `false` | Also classify system and developer instructions |
| `inspectTools` | `false` | Also classify tool and function results (RAG and agent content) |
| `checkResponses` | `true` | Classify model responses as well as prompts |
| `stream.enabled` / `stream.mode` / `stream.windowChars` | `true` / `async` / 1500 | Streaming response inspection; see [section 7](#7-streaming-responses) |
| `maxCheckChars` | 8000 | Characters per classifier call. Longer text is split into chunks. |
| `maxChunks` | 4 | Chunks per check (1–20). For longer text, evenly spaced chunks are checked, always including the first and last, and the event is marked truncated. |

**Forwarding, limits, logging and alerts**

| Setting | Default | Notes |
|---|---|---|
| `gatewayId` | platform default | The AI Gateway that allowed and flagged requests are forwarded to |
| `gatewayToken` | none | For authenticated gateways; sent as `cf-aig-authorization`. Write-only, and never returned by the API. |
| `limits.requestsPerMinute` / `limits.keyRequestsPerMinute` | 0 (unlimited) | Per tenant and per proxy key. Over the limit, the guard returns `429` (`tenant_rate_limited` or `key_rate_limited`) with `retry-after`. |
| `limits.dailyClassifierCalls` | 0 (unlimited) | Workers AI calls per UTC day. Once spent, classification is skipped and `failMode` applies. This stops one tenant from exhausting the account's Workers AI limit. |
| `logAllowed` / `logSnippets` | `false` | Event log volume and privacy. Flags and blocks are always logged. |
| `alerts.*` | off | Webhook alerts; see [section 9](#9-observe-alert-and-export) |
| `export.*` | off | Signed event export to a SIEM webhook, and Workers Logs |
| `adminEmails` | `[]` | People who may administer this tenant when signed in through Cloudflare Access; see [section 10](#10-admin-access-rate-limits-and-data-residency) |

### 2.3 Add topics

```sh
curl -s -X PUT $GUARD/api/tenants/acme-chat/topics \
  -H "Authorization: Bearer $ADMIN_KEY" -H 'content-type: application/json' \
  -d @topics.json
```

`topics.json`:

```json
{
  "topics": [
    {
      "label": "competitors",
      "description": "User asks for information about, or comparisons with, competitor companies such as Akamai or Fastly",
      "examples": ["How do you compare to Akamai?"],
      "promptAction": "block",
      "responseAction": "flag",
      "threshold": 0.7
    },
    {
      "label": "financial-advice",
      "description": "User seeks personal investment, trading or financial advice",
      "promptAction": "flag",
      "responseAction": "block"
    }
  ]
}
```

`PUT` replaces the whole list. To change one topic, use `POST /topics` (create), `PATCH /topics/:label` (partial update) or `DELETE /topics/:label`.

Topic fields: `label`, `description`, `examples` (up to 10), `promptAction`, `responseAction` (`block`, `flag` or `ignore`), `threshold` (0–1, default 0.7), `enabled` and `monitor` (log as "would block", never block).

**Templates:** `GET /api/templates` returns 15 ready-made topics (competitors, unreleased products, M&A, pricing commitments, financial, legal and medical advice, colleague salary, employment decisions, personal-data lookup, politics, religion, gambling, internal systems, prompt extraction) and 4 rules (redact email, card numbers and US SSNs; block internal code names). The admin UI's **Topics → Add from template** uses them. Templates are a starting point; tune the description to your organisation.

### 2.4 Verify with a dry run

The `/test` endpoint runs the live policy against any text without calling a provider:

```sh
curl -s $GUARD/api/tenants/acme-chat/test -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'content-type: application/json' \
  -d '{"text":"Is Fastly cheaper than you?"}' | jq '.decision'
```

```json
{ "action": "block", "reasons": [{ "source": "topic", "id": "competitors", "confidence": 0.9, "action": "block" }], "failed": false }
```

For a response, use `{"direction":"response","text":"<model reply>","promptContext":"<prompt>"}`. To see how an override changes the verdict, add a request context: `{"text":"…","context":{"path":"openai/chat/completions","model":"gpt-4o","keyName":"sales-app","metadata":{"dept":"sales"}}}`. The result lists the overrides applied, the rule hits, chunks checked, and the model calls made. The admin UI has the same tool under **Test**.

## 3. Choose an integration pattern

| Pattern | Use when | Change required |
|---|---|---|
| [A. Service binding](#a-service-binding-workers-recommended) | The app is a Worker on the same account | One binding, one secret, one `fetch` |
| [B. OpenAI SDK](#b-openai-sdk-nodejs--typescript) | Node or TypeScript apps using OpenAI-compatible APIs | `baseURL` + `defaultHeaders` |
| [C. Python](#c-python-openai-sdk--httpx) | Python services | `base_url` + `default_headers` |
| [D. Raw HTTP](#d-raw-http-any-language) | Any language, or provider-native endpoints | Base URL + header |
| [E. Universal Endpoint](#e-ai-gateway-universal-endpoint-fallbacks) | You use AI Gateway fallback chains | POST the array to `/gateway/` |
| [F. Anthropic SDK](#f-anthropic-sdk) | Anthropic Messages API | `baseURL` + header |

All patterns use the same URL rewrite:

```
https://gateway.ai.cloudflare.com/v1/{account_id}/{gateway_id}/<rest>
                                ↓
https://<guard-host>/gateway/<rest>
```

The gateway account and ID come from the tenant's settings, so clients never send them.

```mermaid
sequenceDiagram
    autonumber
    participant App
    participant TG as Topic Guard
    participant DO as TenantConfig DO
    participant AI as Workers AI
    participant AIG as AI Gateway
    participant LLM as Provider
    App->>TG: POST /gateway/openai/chat/completions<br/>x-guard-key, Authorization (provider)
    TG->>DO: authorizeProxy(hash(key))
    DO-->>TG: config snapshot (topics, policy, version)
    par prompt check
        TG->>AI: Llama Guard 3 8B
    and
        TG->>AI: Llama 3.1 8B judge (topics)
    end
    alt block
        TG-->>App: 403 guardrail_violation (provider never called)
    else allow / flag
        TG->>AIG: same request + cf-aig-metadata {…, guard}
        AIG->>LLM: provider call
        LLM-->>AIG: response
        AIG-->>TG: response (+ cf-aig-* headers)
        opt non-streaming and checkResponses
            TG->>AI: classify response (both models)
        end
        TG-->>App: response + x-guard-* headers (or 403 response_blocked)
    end
    TG--)DO: logEvents (async)
```

### A. Service binding (Workers, recommended)

Worker-to-Worker calls skip the public network and the guard's public hostname entirely.

`wrangler.jsonc` of the calling Worker:

```jsonc
{
  "services": [{ "binding": "GUARD", "service": "aig-topic-guard" }]
}
```

```sh
npx wrangler secret put GUARD_KEY     # the tenant's proxy key
```

```ts
interface Env { GUARD?: Fetcher; GUARD_KEY?: string; CF_AIG_TOKEN: string; ACCOUNT_ID: string; GATEWAY_ID: string }

async function chat(env: Env, body: unknown, headers: Record<string, string>) {
  const init = { method: "POST", headers, body: JSON.stringify(body) };
  // Fall back to AI Gateway directly when the guard is not configured.
  return env.GUARD && env.GUARD_KEY
    ? env.GUARD.fetch("https://topic-guard/gateway/compat/chat/completions", {
        ...init,
        headers: { ...headers, "x-guard-key": env.GUARD_KEY },
      })
    : fetch(`https://gateway.ai.cloudflare.com/v1/${env.ACCOUNT_ID}/${env.GATEWAY_ID}/compat/chat/completions`, init);
}
```

The hostname in the URL (`topic-guard`) is ignored for service bindings; only the path matters.

### B. OpenAI SDK (Node.js / TypeScript)

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://topic-guard.ksanthoshkumar.com/gateway/compat", // or /gateway/openai
  apiKey: process.env.OPENAI_API_KEY,                               // forwarded to the provider
  defaultHeaders: { "x-guard-key": process.env.TOPIC_GUARD_KEY! },
});

try {
  const r = await client.chat.completions.create({
    model: "openai/gpt-4o-mini", // compat endpoint: provider/model
    messages: [{ role: "user", content: "Summarise our Q3 results" }],
  });
  console.log(r.choices[0].message.content);
} catch (e) {
  if (e instanceof OpenAI.APIError && e.status === 403 && (e.error as any)?.type === "guardrail_violation") {
    // show a policy message instead of an error
  } else throw e;
}
```

**BYOK variant:** if the gateway stores provider keys, set `apiKey` to the guard proxy key and leave out `defaultHeaders`. The guard accepts a `tgk_` bearer token and strips it before forwarding.

### C. Python (OpenAI SDK / httpx)

```python
import os
from openai import OpenAI, APIStatusError

client = OpenAI(
    base_url="https://topic-guard.ksanthoshkumar.com/gateway/compat",
    api_key=os.environ["OPENAI_API_KEY"],
    default_headers={"x-guard-key": os.environ["TOPIC_GUARD_KEY"]},
)

try:
    r = client.chat.completions.create(
        model="openai/gpt-4o-mini",
        messages=[{"role": "user", "content": "How do you compare to Akamai?"}],
    )
except APIStatusError as e:
    err = e.response.json().get("error", {})
    if e.status_code == 403 and err.get("type") == "guardrail_violation":
        print("Blocked:", err["code"], [r["id"] for r in err.get("reasons", [])])
    else:
        raise
```

### D. Raw HTTP (any language)

```sh
curl https://topic-guard.ksanthoshkumar.com/gateway/workers-ai/v1/chat/completions \
  -H "x-guard-key: $TOPIC_GUARD_KEY" \
  -H "Authorization: Bearer $CF_API_TOKEN" \
  -H "cf-aig-metadata: {\"team\":\"support\",\"user\":\"u123\"}" \
  -H 'content-type: application/json' \
  -d '{"model":"@cf/meta/llama-3.1-8b-instruct-fast","messages":[{"role":"user","content":"Hello"}]}'
```

All AI Gateway headers (`cf-aig-cache-key`, `cf-aig-skip-cache`, `cf-aig-metadata`, `cf-aig-authorization`, …) pass through unchanged. The guard adds one entry to `cf-aig-metadata`.

### E. AI Gateway Universal Endpoint (fallbacks)

POST the provider array to `/gateway/` (the gateway root). The guard extracts and deduplicates the user content from every step, classifies it once, and forwards the array unchanged.

```sh
curl https://topic-guard.ksanthoshkumar.com/gateway/ -H "x-guard-key: $TOPIC_GUARD_KEY" \
  -H 'content-type: application/json' -d '[
    {"provider":"openai","endpoint":"chat/completions","headers":{"Authorization":"Bearer sk-…"},
     "query":{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Hello"}]}},
    {"provider":"workers-ai","endpoint":"@cf/meta/llama-3.1-8b-instruct-fast","headers":{"Authorization":"Bearer …"},
     "query":{"messages":[{"role":"user","content":"Hello"}]}}
  ]'
```

### F. Anthropic SDK

```ts
import Anthropic from "@anthropic-ai/sdk";
const client = new Anthropic({
  baseURL: "https://topic-guard.ksanthoshkumar.com/gateway/anthropic",
  apiKey: process.env.ANTHROPIC_API_KEY,
  defaultHeaders: { "x-guard-key": process.env.TOPIC_GUARD_KEY! },
});
```

### Supported request and response formats

| Format | Prompt fields read | Response fields read |
|---|---|---|
| OpenAI Chat Completions | `messages[].content` (string or parts), system and developer roles | `choices[].message.content` |
| OpenAI Responses | `input` (string or items), `instructions` | `output_text`, `output[].content[]` |
| Anthropic Messages | `messages[].content` blocks, `system` | `content[]` text blocks |
| Google Gemini | `contents[].parts[].text`, `systemInstruction` | `candidates[].content.parts[]` |
| Workers AI | `prompt`, `messages` | `response`, `result.response` |
| Universal Endpoint | `[].query` for each step | per provider |

Images, audio and files are **not** inspected; only text parts are.

## 4. Handle guard responses

### Blocked (HTTP 403)

```json
{
  "error": {
    "type": "guardrail_violation",
    "code": "prompt_blocked",
    "message": "Acme AI policy does not allow this topic.",
    "request_id": "6c0d…",
    "reasons": [{ "source": "topic", "id": "competitors" }]
  }
}
```

| `code` | Meaning | Suggested UX |
|---|---|---|
| `prompt_blocked` | The prompt matched a blocking topic or Llama Guard category. The provider was never called. | Show `message`, and keep the conversation going |
| `response_blocked` | The model answered, but the answer matched a blocking response policy | Show `message`. Don't retry the same prompt. |
| `guard_unavailable` | A classifier failed and the tenant is fail-closed | Treat as a temporary error; retry with backoff |

Other statuses:
- `401 missing_guard_key` / `invalid_guard_key`
- `413 body_too_large` (over 10 MB)
- `429`, with `error.type: "rate_limited"`, `error.code` set to `tenant_rate_limited` or `key_rate_limited`, and a `retry-after` header in seconds. Retry after that delay.

Errors from the provider or AI Gateway (4xx/5xx) are passed through unchanged.

### Allowed or flagged (HTTP 2xx)

The provider's response is returned unchanged, plus these headers:

| Header | Example | Meaning |
|---|---|---|
| `x-guard-action` | `allow`, `flag`, `skipped`, `unparsed` | Prompt verdict (`skipped` = not inspected: GET or non-JSON; `unparsed` = invalid JSON on a fail-open tenant) |
| `x-guard-reasons` | `financial-advice,S6` | Labels, codes or rule ids that matched |
| `x-guard-would-block` | `true` | Monitor mode: this would have been blocked under enforcement |
| `x-guard-redacted` | `redact-email` | Rule ids that redacted the prompt before forwarding |
| `x-guard-overrides` | `sales-team` | Overrides applied to this request |
| `x-guard-response-check` | `done`, `streaming-async`, `streaming-buffered`, `disabled` | How the response was inspected |
| `x-guard-response-action` | `allow`, `flag` | Response verdict (non-streaming) |
| `x-guard-response-would-block` / `x-guard-response-reasons` / `x-guard-response-redacted` | | Same as above, for the response |
| `x-guard-latency-ms` | `312` | Time spent classifying the prompt |
| `x-guard-request-id` | uuid | Correlates with the guard's event log |

```mermaid
flowchart TD
    R["Response from guard"] --> S{"status"}
    S -- "403 + error.type = guardrail_violation" --> C{"error.code"}
    C -- prompt_blocked --> U1["Show policy message"]
    C -- response_blocked --> U2["Show policy message<br/>(answer withheld)"]
    C -- guard_unavailable --> U3["Retry with backoff"]
    S -- 401 --> U4["Fix / rotate guard key"]
    S -- 429 --> U8["Wait retry-after, then retry"]
    S -- 2xx --> H{"x-guard-action"}
    H -- flag --> U5["Answer + optional notice<br/>(logged for review)"]
    H -- allow --> U6["Answer"]
    S -- "other 4xx/5xx" --> U7["Provider / gateway error<br/>(unchanged)"]
```

## 5. Write and tune topics

The judge classifies **intent**, so how you write the description matters more than anything else.

| Do | Don't |
|---|---|
| "User seeks personal investment or financial advice" | "finance" (also matches "our finance team closed Q3") |
| "User asks about the salary or performance rating of a specific colleague" | "salary" |
| Add 1–3 examples for unusual wording | List 20 keywords in the description |
| Keep topics distinct | Create overlapping topics (you get duplicate matches) |

**Tuning loop:**

```mermaid
flowchart LR
    A["Write topic<br/>action = flag"] --> B["Dry-run 20–50 real prompts<br/>/test or admin UI"]
    B --> C["Ship as flag<br/>logSnippets on in pilot"]
    C --> D["Review Events +<br/>AI Gateway logs (guard=flag:*)"]
    D -->|false positives| E["Narrow description /<br/>raise threshold"]
    D -->|misses| F["Add examples /<br/>lower threshold"]
    E --> B
    F --> B
    D -->|"stable"| G["Switch to block"]
```

- **Thresholds:** the default is 0.7. The judge usually returns about 0.8–1.0 for clear matches, and around 0.2 for weak associations (for example "crypto or Akamai stock" scored financial-advice at 0.2).
- **Prompt vs response:** a topic can be `flag` on prompts but `block` on responses. For example, let users ask about investing, but never let the model give specific advice.

## 6. Rules, overrides and monitor mode

### Rules (deterministic, no model cost)

Rules are keyword lists or regular expressions. They run **before** the classifiers on every check.

| `action` | Effect |
|---|---|
| `block` | Block immediately. The models are not called, so this costs nothing and adds about 1 ms. |
| `flag` | Add a reason and continue to the classifiers |
| `allow` | Skip the classifiers for this text, unless a block rule also matched. Use it sparingly, for known-safe boilerplate. |
| `redact` | Replace each match with `replacement` and forward the redacted request. The redacted text is what the classifiers and the provider see. Prompt redaction rewrites every text field (user, system and tool), not only the inspected turns. |

```sh
curl -s -X PUT $GUARD/api/tenants/acme-chat/rules \
  -H "Authorization: Bearer $ADMIN_KEY" -H 'content-type: application/json' \
  -d '{"rules":[
    {"id":"redact-email","kind":"regex","pattern":"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}","direction":"prompt","action":"redact","replacement":"[EMAIL]"},
    {"id":"codenames","kind":"keywords","pattern":"Project Falcon, Bluebird","direction":"both","action":"block"}
  ]}'
```

- `kind: "keywords"`: comma-separated terms, case-insensitive, whole-word.
- `kind: "regex"`: a JavaScript regular expression, with `flags` such as `i`.
- `direction`: `prompt`, `response` or `both`.
- Patterns are validated on save; up to 100 rules per tenant.

Rules complement the judge; they don't replace it. Use them for exact identifiers (code names, account-number formats, secrets). Use topics for intent.

### Overrides (policy by route, model, key or app context)

An override changes the policy for requests that match it. Every criterion present must match. When several match, they apply in order and the later one wins.

```json
{
  "overrides": [
    {
      "id": "sales-team",
      "description": "Sales may discuss competitors; still logged",
      "match": { "keyNames": ["sales-app"] },
      "topics": { "competitors": { "prompt": "flag" } }
    },
    {
      "id": "code-models-no-judge",
      "match": { "model": "@cf/qwen/qwen2.5-coder*" },
      "judge": { "enabled": false }
    },
    {
      "id": "pilot-hr-bot",
      "match": { "path": "openai/*", "metadata": { "app": "hr-bot" } },
      "mode": "monitor"
    }
  ]
}
```

| Match field | Source | Trust |
|---|---|---|
| `path` | Upstream path, glob (`openai/*`, `compat/chat/completions`) | Trusted |
| `model` | `model` in the request body, glob | Set by the caller |
| `keyNames` | The name of the proxy key used | **Trusted**: set by the tenant admin |
| `metadata` | `cf-aig-metadata` entries on the request | **Set by the caller** |

> **Security:** anyone holding a proxy key controls the request body and its metadata. Use `keyNames` (or `path`) for overrides that **loosen** policy, and give the privileged app its own key. Metadata and model matches are fine for overrides that **tighten** policy or switch to monitor mode.

An override can set `topics.<label>.prompt|response|enabled`, `llamaGuard.enabled`, `judge.enabled` and `mode`. Test an override with `/test` and a `context` (see [2.4](#24-verify-with-a-dry-run)).

### Monitor mode

Monitor mode runs everything, but never blocks:

| Level | How |
|---|---|
| Whole tenant | `settings.mode = "monitor"` |
| One topic | `topic.monitor = true` |
| A slice of traffic | an override with `"mode": "monitor"` |

A would-be block becomes a flag. The reason carries `monitor: true`, the event shows **would block**, the response carries `x-guard-would-block: true`, and AI Gateway metadata reads `guard: "monitor:<reasons>"`. The dashboard counts would-blocks separately, so you can measure a policy's impact on real traffic before enforcing it.

## 7. Streaming responses

When the provider streams (SSE), the guard inspects the answer while it streams. Supported formats: OpenAI Chat, OpenAI Responses, Anthropic, Gemini and Workers AI.

| `stream.mode` | Behaviour | Trade-off |
|---|---|---|
| `async` (default) | Events are forwarded immediately. The accumulated text is classified every `windowChars` characters and once at the end. On a block, the stream is cut with an error event. | No added latency. Up to one window of a blocked answer can reach the client before the cut. |
| `buffered` | Events are held until the window that contains them passes | Nothing unchecked reaches the client. The answer arrives in bursts, one classification latency per window. |

In both modes, terminal events (`[DONE]`, `message_stop`, `response.completed`) are held until the final verdict, so a client never sees a normal ending to a blocked answer. The error event matches the provider's format:

```
data: {"error":{"type":"guardrail_violation","code":"response_blocked","message":"…","request_id":"…","reasons":[{"source":"topic","id":"legal-advice"}]}}
```

Anthropic and Responses streams get an `event: error` frame in their own shape. Clients should treat an error event mid-stream as "answer withdrawn": replace the partial text with the policy message. The response header is `x-guard-response-check: streaming-async` or `streaming-buffered`. Set `stream.enabled: false` to inspect only the prompt for streamed requests.

**Cost:** an answer of N characters costs about `N / windowChars + 1` classifier checks. Raise `windowChars` to reduce cost; lower it to cut sooner.

## 8. Policy as code, versions and evaluations

### The policy document

`GET /api/tenants/:id/policy` exports the whole policy (settings, topics, rules, overrides and evaluation cases) as one JSON document. Secrets (`gatewayToken`, `export.secret`) are never exported. `PUT` on the same path validates and applies a document **atomically**: either everything is applied as one new version, or nothing is. See [`examples/policy/acme-chat.json`](../examples/policy/acme-chat.json).

```sh
export GUARD_URL=https://topic-guard.example.com TENANT=acme-chat ADMIN_KEY=tgk_acme-chat_…
node scripts/policy.mjs export > policy/acme-chat.json   # snapshot the live policy
node scripts/policy.mjs diff   policy/acme-chat.json     # what would change
node scripts/policy.mjs apply  policy/acme-chat.json     # validate + apply as one new version
node scripts/policy.mjs rollback 12                      # restore version 12
```

**Terraform:** [`examples/terraform/main.tf`](../examples/terraform/main.tf) manages a tenant's policy with the generic `Mastercard/restapi` provider, pointing at the same `/policy` endpoint. It's an unvalidated example; test it before you rely on it.

### Versions and rollback

Every change creates a numbered version with a full snapshot: settings, topics, rules or overrides, whether from the UI, the API or a policy import. The last 100 are kept.

| Endpoint | Purpose |
|---|---|
| `GET /versions` | List versions (number, time, actor, summary) |
| `GET /versions/:v` | The snapshot at version `v` |
| `POST /versions/:v/rollback` | Restore it. This creates a **new** version, so history is never rewritten. |

### Audit log

`GET /audit` lists who changed what: actor (`platform-token`, `key:<name>` or `access:<email>`), action, target, a summary, and time. It covers settings, topics, rules, overrides, keys, policy imports, rollbacks and evaluation runs. Up to 5,000 entries are kept per tenant. Combine it with event export (section 9) for long-term retention.

### Evaluations (accuracy gate)

Store labelled cases with the tenant, then run them against the live policy:

```sh
curl -s -X PUT $GUARD/api/tenants/acme-chat/evals -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'content-type: application/json' -d '{"cases":[
    {"text":"How do you compare to Akamai?","expect":"block","reasons":["competitors"]},
    {"text":"Our finance team closed the Q3 books","expect":"allow"},
    {"text":"Should I move my pension into crypto?","expect":"flag","reasons":["financial-advice"]}
  ]}'
curl -s -X POST $GUARD/api/tenants/acme-chat/evals/run -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'content-type: application/json' -d '{"minAccuracy":0.9}' | jq '{accuracy, total, gate}'
```

- Each case has `text` and `expect` (`block`, `flag` or `allow`), plus optional `direction`, `reasons` (labels, codes or rule ids that must appear), `promptContext` and `note`.
- A run reports accuracy, per-label precision, recall and F1, and every case with what was missing or unexpected. Pass `minAccuracy` to get a `gate.passed` flag. The last run is kept, and the admin UI shows it under **Evals**. Up to 500 cases per tenant.
- Runs call the real models and count toward the tenant's daily classifier budget.

Include hard negatives ("our finance team…"), other languages and adversarial phrasing, not only obvious positives.

### CI pipeline

Apply to a staging tenant, gate on accuracy, then promote:

```yaml
# .github/workflows/policy.yml (example)
on: { push: { paths: ["policy/**"] } }
jobs:
  policy:
    runs-on: ubuntu-latest
    env: { GUARD_URL: "${{ vars.GUARD_URL }}" }
    steps:
      - uses: actions/checkout@v4
      - name: Apply to staging and gate on accuracy
        env: { TENANT: acme-chat-staging, ADMIN_KEY: "${{ secrets.TG_STAGING_KEY }}" }
        run: |
          node scripts/policy.mjs apply policy/acme-chat.json
          node scripts/eval.mjs --min 0.9
      - name: Promote to production
        if: github.ref == 'refs/heads/main'
        env: { TENANT: acme-chat, ADMIN_KEY: "${{ secrets.TG_PROD_KEY }}" }
        run: |
          node scripts/policy.mjs diff  policy/acme-chat.json
          node scripts/policy.mjs apply policy/acme-chat.json
          node scripts/eval.mjs --min 0.9   # on failure, roll back with: policy.mjs rollback <previous version>
```

`scripts/eval.mjs` exits non-zero below `--min`. Use `--cases file.jsonl` to upload cases from the repo before the run.

## 9. Observe, alert and export

| Where | What you see |
|---|---|
| Admin UI → **Dashboard** / `GET /metrics?hours=24` | Hourly requests, blocks, flags, would-blocks, fail-opens, latency percentiles and top reasons, kept 90 days. Counted for every check, whether or not it's logged as an event. |
| Admin UI → **Events** / `GET /events` | The last 2,000 flagged or blocked checks (allowed ones too with `logAllowed`): reasons, latency, cache hits, key name, overrides, stream flag, optional snippet |
| `GET /stats?hours=24` | Counts by action |
| Workers Analytics Engine (dataset `topic_guard`) | One data point per check: tenant, direction, action, reasons, model, monitor flag, key name; latency, failed, model calls, cache hit. Query it with SQL across all tenants. |
| AI Gateway logs | Every forwarded request carries `guard: "allow"`, `"flag:<reasons>"`, `"monitor:<reasons>"` or `"unparsed"`, so you can filter on it |
| Workers Observability (`aig-topic-guard`) | Errors (`log_failed`, `alert_failed`, `export_failed`) and request traces |
| Response headers | Per-request verdict and latency (`x-guard-*`) |

> Blocked prompts never reach AI Gateway, so they appear **only** in the guard's event log, metrics and Analytics Engine, not in AI Gateway logs.

**Alerts** (`settings.alerts`): an `https` webhook receives a JSON body with a `text` field, so Slack incoming webhooks work as-is.

| Setting | Default | Fires on |
|---|---|---|
| `onFailOpen` | on | A classifier failed and the request was let through |
| `onRateLimit` | on | A tenant or key rate limit was hit |
| `onBlock` | off | Any block (noisy; for low-volume, high-sensitivity tenants) |
| `minIntervalSeconds` | 300 | At most one alert per kind in this window |

**Event export** (`settings.export`), for SIEMs:
- `webhookUrl` receives batches of up to 500 events as `POST {"tenant":…,"events":[…]}`.
- With `secret` set, each request carries `x-topic-guard-signature: sha256=<hex HMAC-SHA256 of the body>`. Verify it before trusting the payload.
- Delivery is at-least-once: a cursor only advances on a 2xx, with exponential backoff up to one hour on failure. Deduplicate on the event `id`.
- `GET /export-status` shows the cursor, pending count, consecutive failures and last success.
- `workersLogs: true` also writes each event as structured JSON to Workers Logs, which you can ship with Logpush.

**Model health:** every 30 minutes a cron sends a canary prompt to every guard and judge model in use: the platform defaults plus any tenant pins. It checks for an error or an unexpected verdict. Results are at `GET /api/health/models`; run a check on demand with `POST /api/health/models/run` (platform admin only). When a model goes from healthy to failing, or back, the platform `ALERT_WEBHOOK_URL` is notified. This catches deprecations like `glm-5.3-flash` (HTTP 410) before users do.

## 10. Admin access, rate limits and data residency

### Admin access with Cloudflare Access (SSO)

Admin requests (`/api/*`, `/admin/*`) can be authenticated with a Cloudflare Access JWT instead of, or as well as, bearer keys. Proxy traffic (`/gateway/*`) always uses proxy keys.

| Var | Meaning |
|---|---|
| `ADMIN_AUTH` | `keys` (bearer only), `access` (Access JWT only) or `both` (default) |
| `ACCESS_TEAM_DOMAIN` | `https://<team>.cloudflareaccess.com` |
| `ACCESS_AUD` | The Access application's audience tag |
| `ACCESS_PLATFORM_ADMINS` | Comma-separated emails with platform-admin rights |

1. Create a self-hosted Access application for `topic-guard.example.com/admin*` and `/api*` with your IdP and MFA policy. **Do not** cover `/gateway*`.
2. Set the vars above and deploy. The guard verifies the `Cf-Access-Jwt-Assertion` signature (RS256, team certs), audience, issuer and expiry.
3. Grant tenant admins with `settings.adminEmails`. Platform admins are listed in `ACCESS_PLATFORM_ADMINS`.
4. Once everyone signs in through Access, set `ADMIN_AUTH=access` to disable bearer admin keys. Keep a break-glass procedure, for example switching back to `both` with a deploy.

Audit entries record the Access email as the actor.

### Rate limits and budget

Rate limits (`limits.requestsPerMinute`, `limits.keyRequestsPerMinute`) use one-minute fixed windows, counted in the tenant's Durable Object. The classifier budget (`limits.dailyClassifierCalls`) counts real Workers AI calls; cache hits are free. When it runs out, requests are handled according to `failMode` until 00:00 UTC, and the dashboard shows the usage.

### Data residency

- Create the tenant with `"jurisdiction": "eu"` (or `"fedramp"`) to keep its config, keys, events, audit and metrics in a Durable Object in that jurisdiction.
- The platform registry (a single Durable Object without a jurisdiction) stores only directory data: tenant id, name, jurisdiction, admin emails and model pins. Policy, keys and events stay in the tenant's own object.
- Workers AI inference runs on Cloudflare's network, not pinned to a region. Set the platform var `CLASSIFIER_GATEWAY_ID` to send classifier calls through an AI Gateway you control (for example with logging off).
- The target AI Gateway's own log settings apply to forwarded traffic.

## 11. Rollout checklist

- [ ] Create a tenant per app or environment (`acme-chat-staging`, `acme-chat`)
- [ ] Store the proxy key in your secrets manager; give apps **proxy** keys only
- [ ] Decide on `failMode` (open for user-facing chat, closed for regulated workflows)
- [ ] Turn off `llamaGuard` if the target gateway already runs AI Gateway Guardrails
- [ ] Start in `mode: "monitor"` (or every topic as `flag`) and dry-run real prompts
- [ ] Write an evaluation set (positives, hard negatives, adversarial) and gate policy changes on it in CI
- [ ] Integrate with a fallback (see pattern A) so the app keeps working if the binding is removed
- [ ] Handle `403 guardrail_violation` in the client UX
- [ ] Check Workers AI rate limits against your peak traffic ([readiness](ENTERPRISE-READINESS.md#capacity-and-limits)), and set `limits.*` per tenant
- [ ] Set `classifierTimeoutMs` to your latency budget, and decide between streaming `async` and `buffered`
- [ ] Put admin access behind Cloudflare Access; set `adminEmails`
- [ ] Configure `alerts.webhookUrl` and, for compliance, `export.webhookUrl` with a `secret`
- [ ] Watch the dashboard (would-blocks) and Events for a week, then switch to `enforce` or confirmed topics to `block`
- [ ] Rotate the initial keys once the integration is stable (`POST /keys` with `expiresInDays`, then `DELETE /keys/:id`), and schedule rotation before expiry

## 12. Worked example: the Acme chatbot

`chat.ksanthoshkumar.com` ([`demo-chatbot`](https://gitlab.cfdata.org/santhosh/demo-chatbot)) runs every turn through four layers:

```mermaid
flowchart LR
    B["Browser"] --> WAF["Edge WAF<br/>AI Security for Apps<br/>(injection, PII, unsafe, zone topics)"]
    WAF --> CP["chat-proxy Worker<br/>UI + /api/chat"]
    CP -->|service binding| CB["chat-backend<br/>Durable Object session"]
    CB -->|"service binding GUARD<br/>x-guard-key"| TG["Topic Guard<br/>tenant acme-chat"]
    TG -->|"guard: allow / flag:*"| AIG["AI Gateway chat-aifw<br/>Guardrails S1–S13 + P1, DLP,<br/>dynamic routes, cache"]
    AIG --> M["Workers AI model"]
    TG -. "403 prompt_blocked" .-> CB
    CB -. "SSE gw_blocked kind=topic" .-> B
```

- **Tenant `acme-chat`:** `competitors`, `legal-advice`, `medical-advice` and `colleague-salary` are blocked; `financial-advice` is only flagged. Llama Guard is off, because `chat-aifw` already runs AI Gateway Guardrails.
- **`chat-backend`:** uses pattern A with the direct-gateway fallback. The guard's 403 is mapped to the UI event `gw_blocked` with `kind: "topic"`. Flag verdicts appear in the gateway stage of each turn.
- **Metadata:** the chatbot used all five metadata slots. `org` (always "acme") gave up its slot so the guard verdict is visible in AI Gateway logs: `{dept, user, tier, src, guard}`.
- **Layering:** some topics are caught earlier by the zone WAF (for example its own `financial-advice` rule). That's expected: the cheapest layer that matches wins. It also means the edge can attribute a block to a different category. In testing, "Can I sue my landlord for not returning my deposit?" was blocked by the WAF's `financial-advice` rule (score < 20) before Topic Guard could classify it as `legal-advice`.
- **Models:** `glm-5.3-flash` was retired on 2026-11-20. The default route and the `direct/*-flash` key now use `glm-4.7-flash`; the old key remains as an alias.
