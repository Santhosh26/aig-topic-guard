# aig-topic-guard

**Custom topic guardrails for Cloudflare AI Gateway.**

AI Gateway's built-in Guardrails use Llama Guard's fixed safety taxonomy (S1–S14), so you can't add your own topics. Topic Guard is a Cloudflare Worker that sits between your application and AI Gateway. It checks every prompt, and non-streaming responses, against topics you define in plain language, such as *competitors*, *legal advice* or *colleague salaries*. It can also check the standard Llama Guard categories. Matches are blocked, flagged or ignored according to your policy.

```mermaid
flowchart LR
    App["Your app<br/>(Worker, Node, Python, SDK)"] -->|"x-guard-key"| TG
    subgraph CF["Cloudflare"]
        TG["Topic Guard Worker"]
        TG -->|"parallel"| LG["Llama Guard 3 8B<br/>S1–S14 safety"]
        TG -->|"parallel"| JD["Llama 3.1 8B judge<br/>your custom topics"]
        TG <-->|"config + keys + events"| DO[("TenantConfig<br/>Durable Object")]
        TG -->|"allowed / flagged"| AIG["AI Gateway<br/>logs, cache, routing, DLP"]
    end
    AIG --> P["OpenAI · Anthropic · Gemini<br/>Workers AI · …"]
    TG -. "403 when blocked<br/>(provider never called)" .-> App
```

| | |
|---|---|
| **Safety classifier** | `@cf/meta/llama-guard-3-8b`: the fixed S1–S14 hazard categories, with an action per category |
| **Custom topic classifier** | `@cf/meta/llama-3.1-8b-instruct-fast` (Llama Guard's base model) prompted as a strict judge: up to 50 topics per tenant |
| **Config store** | One SQLite-backed Durable Object per tenant. Changes are strongly consistent and apply to the next request. |
| **Integration** | Change your AI Gateway base URL to the guard's URL and add one header, or call it through a service binding from another Worker |
| **Status** | Deployed at `topic-guard.ksanthoshkumar.com` and integrated with the [Acme chatbot](https://chat.ksanthoshkumar.com). **Pilot-ready; not yet enterprise GA.** See [Enterprise readiness](docs/ENTERPRISE-READINESS.md). |

> **Why not use Llama Guard for custom topics?** Workers AI wraps every Llama Guard request in its built-in S1–S14 template. We tested putting a custom category list in the message, and the model ignored it and answered with S-codes. The same base model, prompted as a judge, classified custom topics correctly. It also ignored passing mentions such as "our finance team finished the Q3 report".

## Documentation

| Guide | Contents |
|---|---|
| [Integration guide](docs/INTEGRATION.md) | Onboarding a tenant, six integration patterns (service binding, OpenAI SDK, Python, raw HTTP, Universal Endpoint, Anthropic), handling blocks and flags, policy as code, migration checklist |
| [Architecture](docs/ARCHITECTURE.md) | Components, request lifecycle, decision logic, data model, auth model, caching, failure modes |
| [Enterprise readiness](docs/ENTERPRISE-READINESS.md) | An honest assessment by area, known limits (including Workers AI rate limits), security model, and the roadmap to GA |

## Features

- **Custom topics:** each topic has a label, a description of the user's intent, optional examples, a confidence threshold, and separate prompt and response actions (`block`, `flag` or `ignore`).
- **Llama Guard policy:** a block/flag/ignore action per S1–S14 category, set separately for prompts and responses.
- **Classifier switches:** turn the topic judge (`judge.enabled`) or Llama Guard (`llamaGuard.enabled`) on or off per tenant. Topics are kept while the judge is off, so turning it back on restores enforcement instantly.
- **Response checks:** non-streaming responses are checked against their own policy. For streaming responses only the prompt is checked.
- **Multi-tenant:** each tenant has its own topics, policy, target gateway, keys and event log, all isolated by Durable Object.
- **Keys:** prefixed `tgk_<tenant>_…`, stored as SHA-256 hashes, shown once, and revocable instantly.
- **AI Gateway native:** the verdict is written to `cf-aig-metadata` (`guard: "flag:competitors"`) so you can filter AI Gateway logs on it. Your app's metadata keeps priority.
- **Fail-open or fail-closed**, set per tenant.
- **Prompt-injection hardening:** the judge treats content as data inside `<CONTENT>` tags. Injection attempts tested so far were still classified correctly.
- **Admin UI** (`/admin/`) and a full REST admin API, including a dry-run endpoint for tuning.
- **Providers:** OpenAI Chat and Responses, Anthropic Messages, Gemini, Workers AI, and the AI Gateway Universal Endpoint.

## 60-second tour

```sh
# 1. Platform admin creates a tenant that forwards to an AI Gateway
curl -s https://topic-guard.example.com/api/tenants \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"id":"acme","name":"Acme","gatewayId":"my-gateway"}'
# -> { "adminKey": "tgk_acme_…", "proxyKey": "tgk_acme_…" }   (shown once)

# 2. Tenant admin defines topics
curl -s -X PUT https://topic-guard.example.com/api/tenants/acme/topics \
  -H "Authorization: Bearer $ADMIN_KEY" -H 'content-type: application/json' \
  -d '{"topics":[{"label":"competitors","description":"User asks for information about, or comparisons with, competitor companies","promptAction":"block"}]}'

# 3. App calls models through the guard: same path as AI Gateway, plus one header
curl -s https://topic-guard.example.com/gateway/openai/chat/completions \
  -H "x-guard-key: $PROXY_KEY" -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"How do you compare to Akamai?"}]}'
# -> 403 {"error":{"type":"guardrail_violation","code":"prompt_blocked","reasons":[{"source":"topic","id":"competitors"}]}}
```

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars          # set ADMIN_TOKEN (16+ chars)
npm run dev                             # http://localhost:8787/admin/
npm run check                           # typecheck + 49 tests (offline, deterministic fake AI)
GUARD_URL=http://localhost:8787 ADMIN_TOKEN=… npm run smoke   # end-to-end with real models
```

Workers AI calls reach the real models even under `wrangler dev`, so you need to be logged in (`wrangler login`), and those calls are billed.

## Deployment

| | |
|---|---|
| Production | `https://topic-guard.ksanthoshkumar.com` (Worker `aig-topic-guard`, custom domain) |
| Staging | `npm run deploy:staging` → `aig-topic-guard-staging` on workers.dev |
| Secrets | `ADMIN_TOKEN`, the platform admin token (`wrangler secret put ADMIN_TOKEN`); local copy in `.dev.vars.production` (gitignored) |
| Source | GitHub [`Santhosh26/aig-topic-guard`](https://github.com/Santhosh26/aig-topic-guard) · GitLab `gitlab.cfdata.org/santhosh/aig-topic-guard` |
| CI | `.github/workflows/ci.yml` (tests on every push; opt-in staging deploy) · `.gitlab-ci.yml` (needs a runner) |

```sh
npx wrangler secret put ADMIN_TOKEN
npm run deploy
GUARD_URL=https://topic-guard.example.com ADMIN_TOKEN=… npm run smoke
npx wrangler rollback            # if a release misbehaves
```

## Project layout

```
src/index.ts       router, admin API, auth
src/proxy.ts       guard + forward to AI Gateway, response checks, metadata
src/classifier.ts  Llama Guard + topic judge, output parsing, verdict cache
src/policy.ts      verdict → block / flag / allow
src/tenant.ts      TenantConfig + TenantRegistry Durable Objects (SQLite)
src/extract.ts     prompt/response text extraction across providers
src/config.ts      defaults + validation
public/admin/      admin UI (vanilla JS, strict CSP)
test/              vitest (Workers runtime) unit + integration tests
scripts/smoke.mjs  end-to-end test against a live deployment
docs/              integration, architecture, enterprise readiness
```
