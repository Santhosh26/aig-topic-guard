import { bearer, hashKey, parseKey, proxyKeyFrom, safeEqual } from "./auth";
import { classify, type AiRunner } from "./classifier";
import { publicSettings, TENANT_RE } from "./config";
import { decide } from "./policy";
import { guardAndForward, type ProxyDeps } from "./proxy";
import type { TenantConfig, TenantRegistry, Result } from "./tenant";
import { LLAMA_GUARD_CATEGORIES } from "./types";

export { TenantConfig, TenantRegistry } from "./tenant";

type Principal = { kind: "platform" } | { kind: "tenant"; tenantId: string; role: "admin" | "proxy" };

const json = (data: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
const err = (status: number, code: string, message = code) => json({ error: { code, message } }, status);

function tenantStub(env: Env, tenantId: string): DurableObjectStub<TenantConfig> {
  return env.TENANT.get(env.TENANT.idFromName(tenantId)) as DurableObjectStub<TenantConfig>;
}
function registryStub(env: Env): DurableObjectStub<TenantRegistry> {
  return env.REGISTRY.get(env.REGISTRY.idFromName("global")) as DurableObjectStub<TenantRegistry>;
}

function unwrap<T>(r: Result<T>, map: (v: T) => unknown = (v) => v, status = 200): Response {
  return r.ok ? json(map(r.value), status) : err(r.status, r.error);
}

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return Symbol.for("invalid");
  }
}
const INVALID = Symbol.for("invalid");

/** Parse a JSON object body; null when missing, invalid, or not an object. */
async function readObj(req: Request): Promise<Record<string, unknown> | null> {
  const b = await readJson(req);
  return b !== INVALID && typeof b === "object" && b !== null && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
}

/** Resolve the caller of an admin API request. */
async function principal(req: Request, env: Env): Promise<Principal | null> {
  const token = bearer(req);
  if (!token) return null;
  if (env.ADMIN_TOKEN && env.ADMIN_TOKEN.length >= 16 && (await safeEqual(token, env.ADMIN_TOKEN))) return { kind: "platform" };
  const parsed = parseKey(token);
  if (!parsed) return null;
  const role = await tenantStub(env, parsed.tenantId).authenticate(await hashKey(token));
  return role ? { kind: "tenant", tenantId: parsed.tenantId, role } : null;
}

function canAdmin(p: Principal | null, tenantId: string): boolean {
  if (!p) return false;
  return p.kind === "platform" || (p.tenantId === tenantId && p.role === "admin");
}

function proxyDeps(env: Env, ctx: ExecutionContext, tenantId: string, ai: AiRunner): ProxyDeps {
  return {
    ai,
    fetch: (input, init) => fetch(input, init),
    cache: typeof caches !== "undefined" ? caches.default : undefined,
    guardModel: env.GUARD_MODEL,
    judgeModel: env.JUDGE_MODEL,
    classifierGatewayId: env.CLASSIFIER_GATEWAY_ID || undefined,
    upstreamBase: env.UPSTREAM_BASE,
    accountId: env.GATEWAY_ACCOUNT_ID,
    defaultGatewayId: env.DEFAULT_GATEWAY_ID,
    log: (events) => ctx.waitUntil(tenantStub(env, tenantId).logEvents(events).catch((e) => console.error("log_failed", e))),
  };
}

async function handleProxy(req: Request, env: Env, ctx: ExecutionContext, path: string): Promise<Response> {
  const found = proxyKeyFrom(req);
  if (!found) return err(401, "missing_guard_key", "Send your guard key in the x-guard-key header");
  const parsed = parseKey(found.key);
  if (!parsed) return err(401, "invalid_guard_key");
  const cfg = await tenantStub(env, parsed.tenantId)
    .authorizeProxy(await hashKey(found.key))
    .catch(() => null);
  if (!cfg) return err(401, "invalid_guard_key");
  return guardAndForward(req, path, cfg, found.via, proxyDeps(env, ctx, parsed.tenantId, env.AI as unknown as AiRunner));
}

async function handleApi(req: Request, env: Env, segments: string[]): Promise<Response> {
  const p = await principal(req, env);
  const method = req.method;

  // GET /api/me — who am I (used by the admin UI to log in)
  if (segments[0] === "me" && segments.length === 1 && method === "GET") {
    if (!p) return err(401, "unauthorized");
    if (p.kind === "tenant" && p.role !== "admin") return err(403, "admin_key_required");
    return json(p.kind === "platform" ? { kind: "platform" } : { kind: "tenant", tenantId: p.tenantId });
  }

  // GET /api/categories — Llama Guard taxonomy
  if (segments[0] === "categories" && segments.length === 1 && method === "GET") {
    if (!p) return err(401, "unauthorized");
    return json(LLAMA_GUARD_CATEGORIES);
  }

  if (segments[0] !== "tenants") return err(404, "not_found");

  // /api/tenants
  if (segments.length === 1) {
    if (p?.kind !== "platform") return err(p ? 403 : 401, p ? "platform_admin_required" : "unauthorized");
    if (method === "GET") return json({ tenants: await registryStub(env).list() });
    if (method === "POST") {
      const body = await readObj(req);
      if (!body) return err(400, "invalid_json");
      const id = String(body.id ?? "");
      if (!TENANT_RE.test(id)) return err(400, "invalid_tenant_id", "id must be 3-40 chars: lowercase letters, digits, hyphens");
      const name = typeof body.name === "string" ? body.name.slice(0, 100) : id;
      const gatewayId = typeof body.gatewayId === "string" ? body.gatewayId : "";
      if (gatewayId && !/^[a-zA-Z0-9_-]{1,64}$/.test(gatewayId)) return err(400, "invalid_gateway_id");
      const res = await tenantStub(env, id).initialize(id, name, gatewayId);
      if (!res.ok) return err(res.status, res.error);
      await registryStub(env).add(id, name);
      return json({ id, name, gatewayId, ...res.value, note: "Store these keys now; they cannot be shown again." }, 201);
    }
    return err(405, "method_not_allowed");
  }

  const tenantId = segments[1]!;
  if (!TENANT_RE.test(tenantId)) return err(400, "invalid_tenant_id");
  if (!canAdmin(p, tenantId)) return err(p ? 403 : 401, p ? "forbidden" : "unauthorized");
  const t = tenantStub(env, tenantId);
  if (!(await t.exists())) return err(404, "tenant_not_found");
  const sub = segments[2] ?? "";
  const rest = segments.slice(3);

  switch (sub) {
    case "": {
      if (method === "GET") {
        const snap = await t.getSnapshot();
        return json({ tenantId, version: snap.version, settings: publicSettings(snap.settings), topics: snap.topics });
      }
      if (method === "DELETE") {
        if (p?.kind !== "platform") return err(403, "platform_admin_required");
        await t.destroy();
        await registryStub(env).remove(tenantId);
        return json({ deleted: tenantId });
      }
      break;
    }
    case "settings": {
      if (method === "GET") return json(publicSettings((await t.getSnapshot()).settings));
      if (method === "PATCH" || method === "PUT") {
        const body = await readJson(req);
        if (body === INVALID) return err(400, "invalid_json");
        return unwrap(await t.updateSettings(body), publicSettings);
      }
      break;
    }
    case "topics": {
      if (rest.length === 0) {
        if (method === "GET") return json({ topics: (await t.getSnapshot()).topics });
        const body = await readJson(req);
        if (body === INVALID) return err(400, "invalid_json");
        if (method === "PUT") {
          const list = (body as { topics?: unknown })?.topics ?? body;
          return unwrap(await t.replaceTopics(list), (topics) => ({ topics }));
        }
        if (method === "POST") return unwrap(await t.createTopic(body), (v) => v, 201);
      } else if (rest.length === 1) {
        const label = decodeURIComponent(rest[0]!);
        if (method === "GET") {
          const topic = (await t.getSnapshot()).topics.find((x) => x.label === label);
          return topic ? json(topic) : err(404, "topic_not_found");
        }
        if (method === "DELETE") return unwrap(await t.deleteTopic(label), () => ({ deleted: label }));
        if (method === "PUT" || method === "PATCH") {
          const body = await readJson(req);
          if (body === INVALID) return err(400, "invalid_json");
          return unwrap(await t.updateTopic(label, body));
        }
      }
      break;
    }
    case "keys": {
      if (rest.length === 0 && method === "GET") return json({ keys: await t.listKeys() });
      if (rest.length === 0 && method === "POST") {
        const body = await readObj(req);
        if (!body) return err(400, "invalid_json");
        return unwrap(await t.createKey(body.role, body.name), (v) => ({ ...v.info, key: v.key }), 201);
      }
      if (rest.length === 1 && method === "DELETE") return unwrap(await t.revokeKey(rest[0]!), () => ({ revoked: rest[0] }));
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
    case "test": {
      // Dry-run classification against the live policy, without calling any model provider.
      if (method === "POST") {
        const body = await readObj(req);
        if (!body || typeof body.text !== "string" || !body.text.trim())
          return err(400, "text_required");
        const direction = body.direction === "response" ? "response" : "prompt";
        const cfg = await t.getSnapshot();
        const result = await classify(
          cfg,
          {
            direction,
            text: body.text.slice(0, 100_000),
            promptContext: typeof body.promptContext === "string" ? body.promptContext : undefined,
          },
          {
            ai: env.AI as unknown as AiRunner,
            guardModel: env.GUARD_MODEL,
            judgeModel: env.JUDGE_MODEL,
            classifierGatewayId: env.CLASSIFIER_GATEWAY_ID || undefined,
          },
        );
        return json({ direction, decision: decide(cfg, direction, result), classifier: result });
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
        return await handleApi(req, env, segments);
      }
      return env.ASSETS.fetch(req);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (message.includes("tenant_not_found")) return err(404, "tenant_not_found");
      console.error("unhandled", message);
      return err(500, "internal_error");
    }
  },
} satisfies ExportedHandler<Env>;
