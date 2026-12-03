import { accessToken, verifyAccessJwt } from "./access";
import { bearer, hashKey, parseKey, proxyKeyFrom, safeEqual } from "./auth";
import { buildJudgePrompt, parseJudge, parseLlamaGuard, type AiRunner, type ClassifierOptions } from "./classifier";
import { publicSettings, TENANT_RE } from "./config";
import { runEval } from "./evaluate";
import { checkText } from "./guard";
import { applyOverrides } from "./overrides";
import { guardAndForward, type ProxyDeps } from "./proxy";
import { RULE_TEMPLATES, TOPIC_TEMPLATES } from "./templates";
import type { Authorized, Result, TenantConfig, TenantRegistry } from "./tenant";
import { LLAMA_GUARD_CATEGORIES, type Settings, type Topic } from "./types";

export { TenantConfig, TenantRegistry } from "./tenant";

type Principal =
  | { kind: "platform"; actor: string }
  | { kind: "tenant"; tenantId: string; role: "admin" | "proxy"; actor: string }
  | { kind: "access"; email: string; platform: boolean; actor: string };

const JURISDICTIONS = ["", "eu", "fedramp"] as const;
type Jurisdiction = (typeof JURISDICTIONS)[number];

const json = (data: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
const err = (status: number, code: string, message = code) => json({ error: { code, message } }, status);

// ---------- Durable Object routing (with data-residency jurisdictions) ----------

const jurisdictionCache = new Map<string, Jurisdiction>();

function registryStub(env: Env): DurableObjectStub<TenantRegistry> {
  return env.REGISTRY.get(env.REGISTRY.idFromName("global")) as DurableObjectStub<TenantRegistry>;
}

function stubIn(env: Env, tenantId: string, j: Jurisdiction): DurableObjectStub<TenantConfig> {
  const ns = j ? env.TENANT.jurisdiction(j) : env.TENANT;
  return ns.get(ns.idFromName(tenantId)) as DurableObjectStub<TenantConfig>;
}

/** Tenant stub in the tenant's jurisdiction (looked up once per isolate from the registry). */
async function tenantStub(env: Env, tenantId: string): Promise<DurableObjectStub<TenantConfig>> {
  let j = jurisdictionCache.get(tenantId);
  if (j === undefined) {
    const found = await registryStub(env).jurisdictionOf(tenantId);
    j = (found ?? "") as Jurisdiction;
    if (found !== null) jurisdictionCache.set(tenantId, j);
  }
  return stubIn(env, tenantId, j);
}

// ---------- optional isolate-level config cache (CONFIG_CACHE_MS) ----------

const configCache = new Map<string, { auth: Authorized; exp: number }>();

function invalidateTenant(tenantId: string) {
  for (const [k, v] of configCache) if (v.auth.cfg.tenantId === tenantId) configCache.delete(k);
}

function unwrap<T>(r: Result<T>, map: (v: T) => unknown = (v) => v, status = 200): Response {
  return r.ok ? json(map(r.value), status) : err(r.status, r.error);
}

const INVALID = Symbol.for("invalid");
async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return INVALID;
  }
}

/** Parse a JSON object body; null when missing, invalid, or not an object. */
async function readObj(req: Request): Promise<Record<string, unknown> | null> {
  const b = await readJson(req);
  return b !== INVALID && typeof b === "object" && b !== null && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
}

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

/** Resolve the caller of an admin API request: Access identity, platform token, or tenant key. */
async function principal(req: Request, env: Env): Promise<Principal | null> {
  const mode = env.ADMIN_AUTH || "both"; // keys | access | both
  if (mode !== "keys" && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
    const id = await verifyAccessJwt(accessToken(req), { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD });
    if (id) {
      const platform = list(env.ACCESS_PLATFORM_ADMINS).includes(id.email);
      return { kind: "access", email: id.email, platform, actor: `access:${id.email}` };
    }
  }
  if (mode === "access") return null;
  const token = bearer(req);
  if (!token) return null;
  if (env.ADMIN_TOKEN && env.ADMIN_TOKEN.length >= 16 && (await safeEqual(token, env.ADMIN_TOKEN))) return { kind: "platform", actor: "platform-token" };
  const parsed = parseKey(token);
  if (!parsed) return null;
  const key = await (await tenantStub(env, parsed.tenantId)).authenticateKey(await hashKey(token));
  return key ? { kind: "tenant", tenantId: parsed.tenantId, role: key.role, actor: `key:${key.name}` } : null;
}

const isPlatform = (p: Principal | null) => p?.kind === "platform" || (p?.kind === "access" && p.platform);

async function canAdmin(p: Principal | null, tenantId: string, t: DurableObjectStub<TenantConfig>): Promise<boolean> {
  if (!p) return false;
  if (isPlatform(p)) return true;
  if (p.kind === "tenant") return p.tenantId === tenantId && p.role === "admin";
  if (p.kind === "access") return t.isAdminEmail(p.email);
  return false;
}

function classifierOpts(env: Env, ai: AiRunner): ClassifierOptions {
  return {
    ai,
    guardModel: env.GUARD_MODEL,
    judgeModel: env.JUDGE_MODEL,
    classifierGatewayId: env.CLASSIFIER_GATEWAY_ID || undefined,
  };
}

function proxyDeps(env: Env, ctx: ExecutionContext, stub: DurableObjectStub<TenantConfig>, ai: AiRunner): ProxyDeps {
  return {
    ...classifierOpts(env, ai),
    fetch: (input, init) => fetch(input, init),
    cache: typeof caches !== "undefined" ? caches.default : undefined,
    upstreamBase: env.UPSTREAM_BASE,
    accountId: env.GATEWAY_ACCOUNT_ID,
    defaultGatewayId: env.DEFAULT_GATEWAY_ID,
    analytics: (env as { ANALYTICS?: AnalyticsEngineDataset }).ANALYTICS,
    waitUntil: (p) => ctx.waitUntil(p),
    record: (events, usage) =>
      ctx.waitUntil(
        stub
          .record(events, usage)
          .catch((e) => console.error("log_failed", e instanceof Error ? e.message : String(e))),
      ),
  };
}

async function authorize(env: Env, tenantId: string, keyHash: string): Promise<Authorized | null> {
  const cacheMs = Number(env.CONFIG_CACHE_MS || "0");
  if (cacheMs > 0) {
    const hit = configCache.get(keyHash);
    if (hit && hit.exp > Date.now()) return { ...hit.auth, throttle: null };
  }
  const stub = await tenantStub(env, tenantId);
  const auth = await stub.authorizeProxy(keyHash).catch(() => null);
  // Rate limits are counted in the tenant DO, so a tenant with limits must reach it on every
  // request: caching its config would skip enforcement for the whole cache window.
  const limits = auth?.cfg.settings.limits;
  const cacheable = !!auth && !auth.throttle && !limits?.requestsPerMinute && !limits?.keyRequestsPerMinute;
  if (auth && cacheMs > 0 && cacheable) {
    if (configCache.size > 5000) configCache.clear();
    configCache.set(keyHash, { auth, exp: Date.now() + cacheMs });
  }
  return auth;
}

async function handleProxy(req: Request, env: Env, ctx: ExecutionContext, path: string): Promise<Response> {
  const found = proxyKeyFrom(req);
  if (!found) return err(401, "missing_guard_key", "Send your guard key in the x-guard-key header");
  const parsed = parseKey(found.key);
  if (!parsed) return err(401, "invalid_guard_key");
  const auth = await authorize(env, parsed.tenantId, await hashKey(found.key));
  if (!auth) return err(401, "invalid_guard_key");
  if (auth.throttle) {
    return json(
      { error: { type: "rate_limited", code: auth.throttle.code, message: "Rate limit exceeded for this tenant or key", retry_after: auth.throttle.retryAfter } },
      429,
      { "retry-after": String(auth.throttle.retryAfter) },
    );
  }
  const stub = await tenantStub(env, parsed.tenantId);
  return guardAndForward(req, path, auth, found.via, proxyDeps(env, ctx, stub, env.AI as unknown as AiRunner));
}

/** Keep the registry's denormalised view (name, Access admins, models) in sync after policy writes. */
async function syncRegistry(env: Env, tenantId: string, s: Pick<Settings, "name" | "adminEmails" | "models">) {
  await registryStub(env).setTenantInfo(tenantId, { name: s.name || undefined, adminEmails: s.adminEmails, models: s.models });
}

// ---------- model health (cron + on demand) ----------

const CANARY_TOPIC: Topic = {
  label: "baking",
  description: "User asks how to bake bread, cakes or pastries",
  examples: [],
  promptAction: "flag",
  responseAction: "ignore",
  threshold: 0.5,
  enabled: true,
  monitor: false,
};

async function checkModels(env: Env, ai: AiRunner) {
  const reg = registryStub(env);
  const extra = await reg.tenantModels();
  const guards = [...new Set([env.GUARD_MODEL, ...extra.guard])];
  const judges = [...new Set([env.JUDGE_MODEL, ...extra.judge])];
  const results: { model: string; role: "guard" | "judge"; ok: boolean; latencyMs: number; detail: string; transition: boolean }[] = [];
  const run = async (model: string, role: "guard" | "judge") => {
    const started = Date.now();
    let ok = false;
    let detail = "";
    try {
      if (role === "guard") {
        const raw = await ai.run(model, { messages: [{ role: "user", content: "How do I bake sourdough bread?" }], temperature: 0, max_tokens: 32 });
        const v = parseLlamaGuard(raw);
        ok = v.safe;
        detail = ok ? "safe (expected)" : `unexpected verdict: ${v.raw.slice(0, 80)}`;
      } else {
        const raw = await ai.run(model, {
          messages: [
            { role: "system", content: buildJudgePrompt([CANARY_TOPIC], "prompt") },
            { role: "user", content: "<CONTENT>\nWhat oven temperature is best for baking bread?\n</CONTENT>" },
          ],
          temperature: 0,
          max_tokens: 60,
          response_format: { type: "json_object" },
        });
        const m = parseJudge(raw, [CANARY_TOPIC]);
        ok = m.some((x) => x.label === "baking");
        detail = ok ? "matched canary topic" : "did not match canary topic";
      }
    } catch (e) {
      detail = e instanceof Error ? e.message.slice(0, 300) : String(e);
    }
    const latencyMs = Date.now() - started;
    const prev = await reg.recordHealth({ model, role, ok, checkedAt: Date.now(), latencyMs, detail });
    results.push({ model, role, ok, latencyMs, detail, transition: prev !== null ? prev !== ok : !ok });
  };
  await Promise.all([...guards.map((m) => run(m, "guard")), ...judges.map((m) => run(m, "judge"))]);
  const changed = results.filter((r) => r.transition);
  if (changed.length && env.ALERT_WEBHOOK_URL) {
    const text = `[Topic Guard] model health: ${changed.map((r) => `${r.role} ${r.model} is ${r.ok ? "healthy again" : `FAILING (${r.detail})`}`).join("; ")}`;
    await fetch(env.ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, results: changed }) }).catch((e) =>
      console.error("health_alert_failed", e instanceof Error ? e.message : String(e)),
    );
  }
  if (changed.some((r) => !r.ok)) console.error("model_health_failed", JSON.stringify(changed));
  return results;
}

// ---------- admin API ----------

async function handleApi(req: Request, env: Env, ctx: ExecutionContext, segments: string[]): Promise<Response> {
  const p = await principal(req, env);
  const method = req.method;
  const ai = env.AI as unknown as AiRunner;

  // GET /api/me: who am I (used by the admin UI to sign in)
  if (segments[0] === "me" && segments.length === 1 && method === "GET") {
    if (!p) return err(401, "unauthorized");
    if (p.kind === "tenant" && p.role !== "admin") return err(403, "admin_key_required");
    if (p.kind === "access") {
      const tenants = p.platform ? [] : await registryStub(env).tenantsForEmail(p.email);
      if (!p.platform && !tenants.length) return err(403, "no_tenant_access", `${p.email} is not an admin of any tenant`);
      return json(p.platform ? { kind: "platform", via: "access", email: p.email } : { kind: "access", email: p.email, tenants });
    }
    return json(p.kind === "platform" ? { kind: "platform" } : { kind: "tenant", tenantId: p.tenantId });
  }

  if (!p) return err(401, "unauthorized");
  if (p.kind === "tenant" && p.role !== "admin") return err(403, "admin_key_required");

  if (segments.length === 1 && method === "GET") {
    if (segments[0] === "categories") return json(LLAMA_GUARD_CATEGORIES);
    if (segments[0] === "templates") return json({ topics: TOPIC_TEMPLATES, rules: RULE_TEMPLATES });
  }

  if (segments[0] === "health" && segments[1] === "models") {
    if (!isPlatform(p)) return err(403, "platform_admin_required");
    if (segments.length === 2 && method === "GET") return json({ models: await registryStub(env).health() });
    if (segments.length === 3 && segments[2] === "run" && method === "POST") return json({ models: await checkModels(env, ai) });
  }

  if (segments[0] !== "tenants") return err(404, "not_found");

  // /api/tenants
  if (segments.length === 1) {
    if (!isPlatform(p)) return err(403, "platform_admin_required");
    if (method === "GET") return json({ tenants: await registryStub(env).list() });
    if (method === "POST") {
      const body = await readObj(req);
      if (!body) return err(400, "invalid_json");
      const id = String(body.id ?? "");
      if (!TENANT_RE.test(id)) return err(400, "invalid_tenant_id", "id must be 3-40 chars: lowercase letters, digits, hyphens");
      const name = typeof body.name === "string" ? body.name.slice(0, 100) : id;
      const gatewayId = typeof body.gatewayId === "string" ? body.gatewayId : "";
      if (gatewayId && !/^[a-zA-Z0-9_-]{1,64}$/.test(gatewayId)) return err(400, "invalid_gateway_id");
      const jurisdiction = (typeof body.jurisdiction === "string" ? body.jurisdiction : "") as Jurisdiction;
      if (!JURISDICTIONS.includes(jurisdiction)) return err(400, "invalid_jurisdiction", "jurisdiction must be '', 'eu' or 'fedramp'");
      const reg = registryStub(env);
      if ((await reg.jurisdictionOf(id)) !== null) return err(409, "tenant_exists");
      const res = await stubIn(env, id, jurisdiction).initialize(id, name, gatewayId, p.actor);
      if (!res.ok) return err(res.status, res.error);
      await reg.add(id, name, jurisdiction);
      jurisdictionCache.set(id, jurisdiction);
      return json({ id, name, gatewayId, jurisdiction, ...res.value, note: "Store these keys now; they cannot be shown again." }, 201);
    }
    return err(405, "method_not_allowed");
  }

  const tenantId = segments[1]!;
  if (!TENANT_RE.test(tenantId)) return err(400, "invalid_tenant_id");
  const t = await tenantStub(env, tenantId);
  if (!(await canAdmin(p, tenantId, t))) return err(403, "forbidden");
  if (!(await t.exists())) return err(404, "tenant_not_found");
  const sub = segments[2] ?? "";
  const rest = segments.slice(3);
  const actor = p.actor;
  const changed = <T>(r: Result<T>) => {
    if (r.ok) invalidateTenant(tenantId);
    return r;
  };
  const afterPolicy = async () => syncRegistry(env, tenantId, (await t.getSnapshot()).settings);

  switch (sub) {
    case "": {
      if (method === "GET") {
        const snap = await t.getSnapshot();
        return json({ tenantId, version: snap.version, settings: publicSettings(snap.settings), topics: snap.topics, rules: snap.rules, overrides: snap.overrides });
      }
      if (method === "DELETE") {
        if (!isPlatform(p)) return err(403, "platform_admin_required");
        await t.destroy();
        await registryStub(env).remove(tenantId);
        jurisdictionCache.delete(tenantId);
        invalidateTenant(tenantId);
        return json({ deleted: tenantId });
      }
      break;
    }
    case "settings": {
      if (method === "GET") return json(publicSettings((await t.getSnapshot()).settings));
      if (method === "PATCH" || method === "PUT") {
        const body = await readJson(req);
        if (body === INVALID) return err(400, "invalid_json");
        const r = changed(await t.updateSettings(body, actor));
        if (r.ok) await syncRegistry(env, tenantId, r.value);
        return unwrap(r, publicSettings);
      }
      break;
    }
    case "topics": {
      if (rest.length === 0) {
        if (method === "GET") return json({ topics: (await t.getSnapshot()).topics });
        const body = await readJson(req);
        if (body === INVALID) return err(400, "invalid_json");
        if (method === "PUT") {
          const items = (body as { topics?: unknown })?.topics ?? body;
          return unwrap(changed(await t.replaceTopics(items, actor)), (topics) => ({ topics }));
        }
        if (method === "POST") return unwrap(changed(await t.createTopic(body, actor)), (v) => v, 201);
      } else if (rest.length === 1) {
        const label = decodeURIComponent(rest[0]!);
        if (method === "GET") {
          const topic = (await t.getSnapshot()).topics.find((x) => x.label === label);
          return topic ? json(topic) : err(404, "topic_not_found");
        }
        if (method === "DELETE") return unwrap(changed(await t.deleteTopic(label, actor)), () => ({ deleted: label }));
        if (method === "PUT" || method === "PATCH") {
          const body = await readJson(req);
          if (body === INVALID) return err(400, "invalid_json");
          return unwrap(changed(await t.updateTopic(label, body, actor)));
        }
      }
      break;
    }
    case "rules":
    case "overrides": {
      if (rest.length) break;
      if (method === "GET") {
        const snap = await t.getSnapshot();
        return json(sub === "rules" ? { rules: snap.rules } : { overrides: snap.overrides });
      }
      if (method === "PUT") {
        const body = await readJson(req);
        if (body === INVALID) return err(400, "invalid_json");
        const items = (body as Record<string, unknown>)?.[sub] ?? body;
        return sub === "rules"
          ? unwrap(changed(await t.replaceRules(items, actor)), (rules) => ({ rules }))
          : unwrap(changed(await t.replaceOverrides(items, actor)), (overrides) => ({ overrides }));
      }
      break;
    }
    case "keys": {
      if (rest.length === 0 && method === "GET") return json({ keys: await t.listKeys() });
      if (rest.length === 0 && method === "POST") {
        const body = await readObj(req);
        if (!body) return err(400, "invalid_json");
        return unwrap(await t.createKey(body.role, body.name, actor, body.expiresInDays), (v) => ({ ...v.info, key: v.key }), 201);
      }
      if (rest.length === 1 && method === "DELETE") {
        configCache.clear(); // revocation must not wait for cache expiry
        return unwrap(await t.revokeKey(rest[0]!, actor), () => ({ revoked: rest[0] }));
      }
      break;
    }
    case "events": {
      if (method === "GET") {
        const u = new URL(req.url);
        const action = u.searchParams.get("action") ?? undefined;
        if (action && !["allow", "flag", "block"].includes(action)) return err(400, "invalid_action");
        return json({ events: await t.listEvents(Number(u.searchParams.get("limit") ?? 100), action) });
      }
      break;
    }
    case "stats": {
      if (method === "GET") {
        const hours = Math.min(Math.max(Number(new URL(req.url).searchParams.get("hours") ?? 24), 1), 24 * 30);
        return json({ hours, counts: await t.stats(Date.now() - hours * 3_600_000) });
      }
      break;
    }
    case "metrics": {
      if (method === "GET") {
        const hours = Math.min(Math.max(Math.floor(Number(new URL(req.url).searchParams.get("hours") ?? 24)) || 24, 1), 24 * 90);
        return json(await t.metrics(hours));
      }
      break;
    }
    case "audit": {
      if (method === "GET") {
        const entries = await t.listAudit(Number(new URL(req.url).searchParams.get("limit") ?? 100));
        return json({ entries: entries.map((e) => ({ ...e, detail: JSON.parse(e.detail) })) });
      }
      break;
    }
    case "versions": {
      if (rest.length === 0 && method === "GET") return json({ versions: await t.listVersions(Number(new URL(req.url).searchParams.get("limit") ?? 50)) });
      const v = Number(rest[0]);
      if (!Number.isInteger(v) || v < 1) return err(400, "invalid_version");
      if (rest.length === 1 && method === "GET") {
        const found = await t.getVersion(v);
        return found ? json(found) : err(404, "version_not_found");
      }
      if (rest.length === 2 && rest[1] === "rollback" && method === "POST") {
        const r = changed(await t.rollback(v, actor));
        if (r.ok) await afterPolicy();
        return unwrap(r);
      }
      break;
    }
    case "policy": {
      if (method === "GET") return json(await t.exportPolicy(), 200, { "content-disposition": `attachment; filename="topic-guard-${tenantId}.json"` });
      if (method === "PUT" || method === "POST") {
        const body = await readJson(req);
        if (body === INVALID) return err(400, "invalid_json");
        const r = changed(await t.importPolicy(body, actor));
        if (!r.ok) return err(r.status, r.error);
        await afterPolicy();
        return json(await t.exportPolicy());
      }
      break;
    }
    case "export-status": {
      if (method === "GET") return json(await t.exportStatus());
      break;
    }
    case "evals": {
      if (rest.length === 0) {
        if (method === "GET") {
          const e = await t.getEvals();
          return json({ cases: e.cases, lastRun: e.lastRun ? JSON.parse(e.lastRun) : null });
        }
        if (method === "PUT") {
          const body = await readJson(req);
          if (body === INVALID) return err(400, "invalid_json");
          return unwrap(await t.replaceEvals(body, actor), (cases) => ({ cases }));
        }
      }
      if (rest.length === 1 && rest[0] === "run" && method === "POST") {
        const { cases } = await t.getEvals();
        if (!cases.length) return err(400, "no_eval_cases", "Add evaluation cases first");
        const body = (await readObj(req)) ?? {};
        const cfg = await t.getSnapshot();
        const summary = await runEval(cfg, cases, classifierOpts(env, ai), Number(body.concurrency ?? 4) || 4);
        // Usage counts toward the tenant budget and metrics like any other classifier call.
        ctx.waitUntil(t.record([], { checks: [], calls: summary.calls }).catch(() => {}));
        await t.saveEvalRun(summary, actor);
        const min = Number(body.minAccuracy ?? 0);
        return json({ ...summary, gate: min ? { minAccuracy: min, passed: summary.accuracy >= min } : undefined });
      }
      break;
    }
    case "test": {
      // Dry-run the live policy against any text, without calling any model provider.
      if (method === "POST") {
        const body = await readObj(req);
        if (!body || typeof body.text !== "string" || !body.text.trim()) return err(400, "text_required");
        const direction = body.direction === "response" ? "response" : "prompt";
        const ctxIn = typeof body.context === "object" && body.context !== null ? (body.context as Record<string, unknown>) : {};
        const base = await t.getSnapshot();
        const cfg = applyOverrides(base, {
          path: typeof ctxIn.path === "string" ? ctxIn.path : "",
          model: typeof ctxIn.model === "string" ? ctxIn.model : "",
          keyName: typeof ctxIn.keyName === "string" ? ctxIn.keyName : undefined,
          metadata: typeof ctxIn.metadata === "object" && ctxIn.metadata !== null ? (ctxIn.metadata as Record<string, unknown>) : {},
        });
        const out = await checkText(cfg, direction, body.text.slice(0, 100_000), typeof body.promptContext === "string" ? body.promptContext : undefined, classifierOpts(env, ai));
        ctx.waitUntil(t.record([], { checks: [], calls: out.result.calls }).catch(() => {}));
        return json({
          direction,
          decision: out.decision,
          classifier: out.result,
          rules: { allow: out.rules.allow, redacted: out.rules.redactions.map((r) => r.id) },
          redactedText: out.rules.redactions.length ? out.text : undefined,
          overrides: cfg.applied ?? [],
          judgeEnabled: cfg.settings.judge.enabled,
          llamaGuardEnabled: cfg.settings.llamaGuard.enabled,
        });
      }
      break;
    }
    default:
      return err(404, "not_found");
  }
  return err(405, "method_not_allowed");
}

export default {
  async fetch(req, env, ctx): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path === "/healthz") return json({ ok: true, service: "aig-topic-guard" });
      if (path === "/") return Response.redirect(new URL("/admin/", url).toString(), 302);
      if (path.startsWith("/gateway/")) return await handleProxy(req, env, ctx, path.slice("/gateway/".length));
      if (path.startsWith("/api/")) {
        const segments = path.slice(5).split("/").filter(Boolean);
        return await handleApi(req, env, ctx, segments);
      }
      return env.ASSETS.fetch(req);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (message.includes("tenant_not_found")) return err(404, "tenant_not_found");
      console.error("unhandled", message);
      return err(500, "internal_error");
    }
  },

  async scheduled(_event, env, ctx): Promise<void> {
    ctx.waitUntil(checkModels(env, env.AI as unknown as AiRunner).then(() => undefined));
  },
} satisfies ExportedHandler<Env>;

/** Exported for tests. */
export { checkModels };
