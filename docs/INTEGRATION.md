# Integration guide

This guide takes an application from "calls AI Gateway directly" to "calls AI Gateway through Topic Guard". The guard keeps AI Gateway's URL layout, so most integrations change only the base URL and add one header.

- [1. Concepts](#1-concepts)
- [2. Onboard a tenant](#2-onboard-a-tenant)
- [3. Choose an integration pattern](#3-choose-an-integration-pattern)
- [4. Handle guard responses](#4-handle-guard-responses)
- [5. Write and tune topics](#5-write-and-tune-topics)
- [6. Manage policy as code](#6-manage-policy-as-code)
- [7. Observe](#7-observe)
- [8. Rollout checklist](#8-rollout-checklist)
- [9. Worked example: the Acme chatbot](#9-worked-example-the-acme-chatbot)

---

## 1. Concepts

| Term | Meaning |
|---|---|
| **Tenant** | An isolated policy domain (team, app or customer) with its own topics, Llama Guard policy, target AI Gateway, keys and event log |
| **Platform admin** | Holder of `ADMIN_TOKEN`. Creates and deletes tenants and can administer any tenant. |
| **Admin key** | `tgk_<tenant>_…` with role `admin`. Manages one tenant: topics, settings, keys, events. Can also call the proxy, which is useful for testing. |
| **Proxy key** | `tgk_<tenant>_…` with role `proxy`. Can only call `/gateway/*`. Give this key to applications. |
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

### 2.2 Configure settings (tenant admin)

```sh
curl -s -X PATCH $GUARD/api/tenants/acme-chat/settings \
  -H "Authorization: Bearer $ADMIN_KEY" -H 'content-type: application/json' \
  -d '{
    "failMode": "open",
    "checkResponses": true,
    "inspectScope": "last_user",
    "llamaGuard": { "enabled": false },
    "logAllowed": false,
    "logSnippets": false,
    "blockMessage": "Acme AI policy does not allow this topic."
  }'
```

| Setting | Default | Notes |
|---|---|---|
| `gatewayId` | platform default | The AI Gateway that allowed and flagged requests are forwarded to |
| `gatewayToken` | none | For authenticated gateways; sent as `cf-aig-authorization`. Write-only, and never returned by the API. |
| `failMode` | `open` | `open`: if a classifier errors, the request goes through and is flagged. `closed`: it is blocked with `guard_unavailable`. |
| `checkResponses` | `true` | Classify non-streaming responses as well |
| `inspectScope` | `last_user` | `all_user` also checks earlier user turns, at the cost of more tokens and latency |
| `llamaGuard.enabled` | `true` | Turn this off if the target gateway already runs AI Gateway Guardrails, so S1–S14 isn't checked twice |
| `judge.enabled` | `true` | Master switch for the custom-topic judge. When `false`, topics are kept but not evaluated and no judge calls are made (a kill switch, or Llama Guard-only mode). If both classifiers are off, traffic passes through unchecked. |
| `llamaGuard.categories` | S1, S3, S4, S9, S11 block; others flag | Per category: `{ "prompt": "block", "response": "flag" }` |
| `maxCheckChars` | 8000 | Longer text is clipped: head and tail are kept |
| `cacheTtlSeconds` | 300 | Reuse the verdict for identical text. Invalidated on any config change. |
| `logAllowed` / `logSnippets` | `false` | Event log volume and privacy. Flags and blocks are always logged. |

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

For a response, use `{"direction":"response","text":"<model reply>","promptContext":"<prompt>"}`. The admin UI has the same tool under **Test a prompt**.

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

Other statuses: `401 missing_guard_key` / `invalid_guard_key`, `413 body_too_large` (over 10 MB). Errors from the provider or AI Gateway (4xx/5xx) are passed through unchanged.

### Allowed or flagged (HTTP 2xx)

The provider's response is returned unchanged, plus these headers:

| Header | Example | Meaning |
|---|---|---|
| `x-guard-action` | `allow`, `flag`, `skipped` | Prompt verdict (`skipped` = not inspected: GET or non-JSON) |
| `x-guard-reasons` | `financial-advice,S6` | Labels or codes that matched |
| `x-guard-response-check` | `done`, `skipped-streaming`, `disabled` | Whether the response was inspected |
| `x-guard-response-action` | `allow`, `flag` | Response verdict |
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

## 6. Manage policy as code

Keep `topics.json` and `settings.json` in your repo and apply them from CI. `PUT /topics` is idempotent and replaces the full list.

```yaml
# .github/workflows/policy.yml (example)
on: { push: { paths: ["policy/**"] } }
jobs:
  apply:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Dry-run regression prompts
        run: |
          for t in "$(jq -r '.must_block[]' policy/regression.json)"; do
            curl -sf "$GUARD/api/tenants/$TENANT/test" -H "Authorization: Bearer $ADMIN_KEY" \
              -H 'content-type: application/json' -d "$(jq -n --arg t "$t" '{text:$t}')" \
              | jq -e '.decision.action == "block"'
          done
      - name: Apply
        run: |
          curl -sf -X PUT "$GUARD/api/tenants/$TENANT/topics" -H "Authorization: Bearer $ADMIN_KEY" \
            -H 'content-type: application/json' -d @policy/topics.json
          curl -sf -X PATCH "$GUARD/api/tenants/$TENANT/settings" -H "Authorization: Bearer $ADMIN_KEY" \
            -H 'content-type: application/json' -d @policy/settings.json
    env: { GUARD: "${{ vars.GUARD_URL }}", TENANT: acme-chat, ADMIN_KEY: "${{ secrets.TOPIC_GUARD_ADMIN_KEY }}" }
```

A dry run tests the new topics only once they're applied, because `/test` uses the live config. For a true pre-apply check, keep a staging tenant: apply there, run the regression prompts, then apply to production.

## 7. Observe

| Where | What you see |
|---|---|
| Admin UI → **Events** / `GET /events` | The last 2,000 flagged or blocked checks (allowed ones too with `logAllowed`): reasons, latency, cache hits, optional snippet |
| `GET /stats?hours=24` | Counts by action |
| AI Gateway logs | Every forwarded request carries `guard: "allow"`, `"flag:<reasons>"` or `"unparsed"`, so you can filter on it in the dashboard or via the Logs API |
| Workers Observability (`aig-topic-guard`) | Errors (`log_failed`, `unhandled`) and request traces |
| Response headers | Per-request verdict and latency (`x-guard-*`) |

> Blocked prompts never reach AI Gateway, so they appear **only** in the guard's event log, not in AI Gateway logs.

## 8. Rollout checklist

- [ ] Create a tenant per app or environment (`acme-chat-staging`, `acme-chat`)
- [ ] Store the proxy key in your secrets manager; give apps **proxy** keys only
- [ ] Decide on `failMode` (open for user-facing chat, closed for regulated workflows)
- [ ] Turn off `llamaGuard` if the target gateway already runs AI Gateway Guardrails
- [ ] Start every topic as `flag` and dry-run real prompts
- [ ] Integrate with a fallback (see pattern A) so the app keeps working if the binding is removed
- [ ] Handle `403 guardrail_violation` in the client UX
- [ ] Check Workers AI rate limits against your peak traffic ([readiness](ENTERPRISE-READINESS.md#capacity-and-limits))
- [ ] Watch Events and AI Gateway logs for a week, then switch confirmed topics to `block`
- [ ] Rotate the initial keys once the integration is stable (`POST /keys`, then `DELETE /keys/:id`)

## 9. Worked example: the Acme chatbot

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
- **Layering:** some topics are caught earlier by the zone WAF (for example its own `financial-advice` rule). That's expected: the cheapest layer that matches wins.
