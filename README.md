# aig-topic-guard

**Custom topic guardrails for Cloudflare AI Gateway.**

AI Gateway's built-in Guardrails use Llama Guard's fixed safety taxonomy (S1–S14), so you can't add your own topics. Topic Guard is a Cloudflare Worker that sits between your application and AI Gateway. It checks every prompt and response (streaming included) against topics you define in plain language, such as *competitors*, *legal advice* or *colleague salaries*. It can also check the standard Llama Guard categories. Matches are blocked, flagged or ignored according to your policy.

```mermaid
flowchart LR
    App["Your app<br/>(Worker, Node, Python, SDK)"] -->|"x-guard-key"| TG
    subgraph CF["Cloudflare"]
        TG["Topic Guard Worker"]
        TG -->|"parallel"| LG["Llama Guard 3 8B<br/>S1–S14 safety"]
        TG -->|"parallel"| JD["Llama 3.1 8B judge<br/>your custom topics"]
        TG -->|"first, no model"| RU["Rules<br/>keywords · regex · redact"]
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
| **Status** | Deployed at `topic-guard.ksanthoshkumar.com` and integrated with the [Acme chatbot](https://chat.ksanthoshkumar.com). **Feature-complete for an enterprise pilot; GA needs a Workers AI capacity sign-off, secret encryption and staging.** See [Enterprise readiness](docs/ENTERPRISE-READINESS.md). |

> **Why not use Llama Guard for custom topics?** Workers AI wraps every Llama Guard request in its built-in S1–S14 template. We tested putting a custom category list in the message, and the model ignored it and answered with S-codes. The same base model, prompted as a judge, classified custom topics correctly. It also ignored passing mentions such as "our finance team finished the Q3 report".
>
> **So is the judge required?** Only if you want custom topics: it is the one component that enforces them. You can turn it off (`judge.enabled: false`) for Llama Guard-only mode, use keyword/regex **rules** for a model-free policy, or turn it off for selected models or keys with an **override**.

## Documentation

| Guide | Contents |
|---|---|
| [Integration guide](docs/INTEGRATION.md) | Onboarding a tenant and every setting, six integration patterns (service binding, OpenAI SDK, Python, raw HTTP, Universal Endpoint, Anthropic), handling blocks, flags and stream cuts, rules, overrides, monitor mode, policy as code and evaluations, alerts and SIEM export, Access SSO, residency, rollout checklist |
| [Architecture](docs/ARCHITECTURE.md) | Components, request lifecycle (rules, overrides, streaming), decision logic, classifiers, data model, auth (keys and Access), caching, failure modes, bindings |
| [Enterprise readiness](docs/ENTERPRISE-READINESS.md) | An honest assessment by area, known limits (including Workers AI rate limits), security model, and the roadmap to GA |

## Features

**Detection**
- **Custom topics:** each topic has a label, a description of the user's intent, optional examples, a confidence threshold, separate prompt and response actions (`block`, `flag` or `ignore`), and an optional monitor-only flag. There are 15 templates to start from.
- **Llama Guard policy:** a block/flag/ignore action per S1–S14 category, set separately for prompts and responses.
- **Rules:** keyword lists or regular expressions that `block`, `flag`, `allow` (skip the models) or `redact` (replace the match and forward). They run before the models at no inference cost.
- **Coverage:** the last N user turns by default, optional system and tool content, and long text classified in chunks.
- **Streaming:** SSE responses are checked in windows while they stream (`async` cuts the stream on a block; `buffered` never leaks unchecked text). Five provider formats are supported.
- **Classifier switches:** turn the judge or Llama Guard on or off per tenant or per override. Per-tenant model pins.

**Policy**
- **Monitor mode** per tenant, topic or override: would-be blocks are logged and counted, never enforced.
- **Overrides:** a different policy by upstream path, model, proxy key name or request metadata.
- **Versions and rollback:** every change is a numbered snapshot. Rollback is one call.
- **Policy as code:** one JSON document per tenant with export, diff, apply and rollback (`scripts/policy.mjs`), a Terraform example, and atomic imports.
- **Evaluations:** labelled test cases per tenant, with precision and recall per topic and a CI accuracy gate (`scripts/eval.mjs`).

**Operations and security**
- **Multi-tenant:** each tenant has its own topics, policy, target gateway, keys, events, audit and metrics, isolated in its own Durable Object, optionally in the `eu` or `fedramp` jurisdiction.
- **Admin access:** bearer keys (prefixed `tgk_<tenant>_…`, SHA-256 hashed, revocable, optional expiry) and/or Cloudflare Access SSO with platform and tenant roles.
- **Audit log** of every policy, key and evaluation change.
- **Limits:** requests per minute per tenant and per key (429 with `retry-after`), and a daily classifier-call budget.
- **Resilience:** per-call classifier timeout; fail-open or fail-closed per tenant.
- **Observability:** a dashboard with hourly metrics and latency percentiles, an event log, Analytics Engine, Slack-compatible alerts, HMAC-signed SIEM export, Workers Logs, and a model health cron.
- **AI Gateway native:** the verdict is written to `cf-aig-metadata` (`guard: "flag:competitors"` or `"monitor:…"`) so you can filter AI Gateway logs on it. Your app's metadata keeps priority.
- **Admin UI** (`/admin/`) and a full REST admin API, including a dry-run endpoint that can simulate overrides.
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

# 4. Manage the whole policy as code, and gate changes on accuracy
GUARD_URL=https://topic-guard.example.com TENANT=acme ADMIN_KEY=$ADMIN_KEY node scripts/policy.mjs apply examples/policy/acme-chat.json
GUARD_URL=https://topic-guard.example.com TENANT=acme ADMIN_KEY=$ADMIN_KEY node scripts/eval.mjs --min 0.9
```

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars          # set ADMIN_TOKEN (16+ chars)
npm run dev                             # http://localhost:8787/admin/
npm run check                           # typecheck + 90 tests (offline, deterministic fake AI)
GUARD_URL=http://localhost:8787 ADMIN_TOKEN=… npm run smoke   # end-to-end with real models
```

Workers AI calls reach the real models even under `wrangler dev`, so you need to be logged in (`wrangler login`), and those calls are billed.

## Deployment

| | |
|---|---|
| Production | `https://topic-guard.ksanthoshkumar.com` (Worker `aig-topic-guard`, custom domain) |
| Staging | `npm run deploy:staging` → `aig-topic-guard-staging` on workers.dev |
| Secrets | `ADMIN_TOKEN`, the platform admin token (`wrangler secret put ADMIN_TOKEN`); local copy in `.dev.vars.production` (gitignored) |
| Vars | `ADMIN_AUTH`, `ACCESS_*`, `CONFIG_CACHE_MS`, `ALERT_WEBHOOK_URL`, `CLASSIFIER_GATEWAY_ID`, models and gateway defaults ([full list](docs/ARCHITECTURE.md#deployment-topology)) |
| Bindings | Workers AI, Durable Objects `TENANT` / `REGISTRY`, Analytics Engine `ANALYTICS`, static assets, cron `*/30 * * * *` (model health) |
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
src/index.ts       router, admin API, auth dispatch, cron (model health)
src/proxy.ts       guard + forward to AI Gateway, overrides, redaction, response checks, metadata
src/stream.ts      streaming (SSE) response guard
src/guard.ts       checkText: rules → classifiers → decision
src/rules.ts       keyword / regex rules, redaction
src/overrides.ts   per-path / model / key / metadata policy overrides
src/classifier.ts  Llama Guard + topic judge, timeouts, chunking, verdict cache
src/policy.ts      verdict → block / flag / allow, monitor mode
src/tenant.ts      TenantConfig + TenantRegistry Durable Objects: config, keys, events, audit,
                   versions, metrics, usage, rate limits, alerts, export, evals
src/evaluate.ts    evaluation runs and per-label metrics
src/access.ts      Cloudflare Access JWT verification
src/templates.ts   topic and rule templates
src/extract.ts     prompt/response text extraction across providers
src/config.ts      defaults + validation
public/admin/      admin UI (vanilla JS, strict CSP)
test/              vitest (Workers runtime) unit, integration and feature tests
scripts/           smoke.mjs (end-to-end), eval.mjs (accuracy gate), policy.mjs (policy as code)
examples/          policy document and Terraform example
docs/              integration, architecture, enterprise readiness
```
