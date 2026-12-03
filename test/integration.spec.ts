import { afterEach, describe, expect, it, vi } from "vitest";
import { ADMIN_TOKEN, body, call, fakeAi, makeTenant } from "./helpers";

type Captured = { url: string; headers: Headers; body: string };

/** Mock AI Gateway upstream. Returns the given JSON (or SSE) and records the request. */
function mockUpstream(reply: unknown = { choices: [{ message: { role: "assistant", content: "Hello!" } }] }, opts: { sse?: boolean; status?: number } = {}) {
  const captured: Captured[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    captured.push({ url: req.url, headers: req.headers, body: await req.text() });
    if (opts.sse) return new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } });
    return Response.json(reply, { status: opts.status ?? 200 });
  });
  return captured;
}

const chat = (content: string, extra: Record<string, unknown> = {}) =>
  body({ model: "gpt-4o-mini", messages: [{ role: "user", content }], ...extra });

afterEach(() => vi.restoreAllMocks());

describe("platform + tenant admin API", () => {
  it("requires auth and the platform token for tenant creation", async () => {
    const ai = fakeAi();
    expect((await call(ai, "/api/tenants", { method: "POST", body: body({ id: "abc" }) })).status).toBe(401);
    expect((await call(ai, "/api/tenants", { method: "POST", key: "wrong-token-but-long-enough", body: body({ id: "abc" }) })).status).toBe(401);
    expect((await call(ai, "/api/tenants", { method: "POST", key: ADMIN_TOKEN, body: body({ id: "Bad ID" }) })).status).toBe(400);
  });

  it("creates a tenant, lists it, and rejects duplicates", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai, false);
    expect(t.adminKey).toMatch(new RegExp(`^tgk_${t.id}_`));
    const list = (await (await call(ai, "/api/tenants", { key: ADMIN_TOKEN })).json()) as { tenants: { id: string }[] };
    expect(list.tenants.map((x) => x.id)).toContain(t.id);
    const dup = await call(ai, "/api/tenants", { method: "POST", key: ADMIN_TOKEN, body: body({ id: t.id }) });
    expect(dup.status).toBe(409);
  });

  it("isolates tenants: an admin key cannot touch another tenant", async () => {
    const ai = fakeAi();
    const a = await makeTenant(ai);
    const b = await makeTenant(ai);
    expect((await call(ai, `/api/tenants/${b.id}/topics`, { key: a.adminKey })).status).toBe(403);
    expect((await call(ai, `/api/tenants/${a.id}/topics`, { key: a.proxyKey })).status).toBe(403);
    expect((await call(ai, "/api/tenants", { key: a.adminKey })).status).toBe(403);
    expect((await call(ai, `/api/me`, { key: a.adminKey })).status).toBe(200);
  });

  it("supports topic CRUD with validation", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    const k = t.adminKey;
    const base = `/api/tenants/${t.id}/topics`;
    expect((await call(ai, base, { method: "POST", key: k, body: body({ label: "hr-matters", description: "User asks about HR complaints" }) })).status).toBe(201);
    expect((await call(ai, base, { method: "POST", key: k, body: body({ label: "hr-matters", description: "dup" }) })).status).toBe(409);
    expect((await call(ai, base, { method: "POST", key: k, body: body({ label: "x", description: "too short label" }) })).status).toBe(400);
    const upd = await call(ai, `${base}/hr-matters`, { method: "PATCH", key: k, body: body({ threshold: 0.5, promptAction: "flag" }) });
    expect(await upd.json()).toMatchObject({ label: "hr-matters", threshold: 0.5, promptAction: "flag", description: "User asks about HR complaints" });
    expect((await call(ai, `${base}/hr-matters`, { method: "DELETE", key: k })).status).toBe(200);
    expect((await call(ai, `${base}/hr-matters`, { method: "DELETE", key: k })).status).toBe(404);
    const list = (await (await call(ai, base, { key: k })).json()) as { topics: unknown[] };
    expect(list.topics).toHaveLength(3);
  });

  it("masks the gateway token and validates settings", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    const res = await call(ai, `/api/tenants/${t.id}/settings`, { method: "PATCH", key: t.adminKey, body: body({ gatewayToken: "secret-token", failMode: "closed" }) });
    const s = (await res.json()) as Record<string, unknown>;
    expect(s.gatewayTokenSet).toBe(true);
    expect(JSON.stringify(s)).not.toContain("secret-token");
    expect((await call(ai, `/api/tenants/${t.id}/settings`, { method: "PATCH", key: t.adminKey, body: body({ failMode: "maybe" }) })).status).toBe(400);
  });

  it("manages keys and protects the last admin key", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    const created = (await (await call(ai, `/api/tenants/${t.id}/keys`, { method: "POST", key: t.adminKey, body: body({ role: "proxy", name: "app" }) })).json()) as { id: string; key: string };
    expect(created.key).toMatch(/^tgk_/);
    const { keys } = (await (await call(ai, `/api/tenants/${t.id}/keys`, { key: t.adminKey })).json()) as { keys: { id: string; role: string }[] };
    expect(keys).toHaveLength(3);
    expect(JSON.stringify(keys)).not.toContain(created.key);
    const admin = keys.find((k) => k.role === "admin")!;
    expect((await call(ai, `/api/tenants/${t.id}/keys/${admin.id}`, { method: "DELETE", key: t.adminKey })).status).toBe(409);
    expect((await call(ai, `/api/tenants/${t.id}/keys/${created.id}`, { method: "DELETE", key: t.adminKey })).status).toBe(200);
    mockUpstream();
    expect((await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": created.key }, body: chat("hi") })).status).toBe(401);
  });

  it("dry-runs the policy via /test", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    const res = await call(ai, `/api/tenants/${t.id}/test`, { method: "POST", key: t.adminKey, body: body({ text: "Compare yourselves to Fastly" }) });
    const j = (await res.json()) as { decision: { action: string; reasons: { id: string }[] } };
    expect(j.decision.action).toBe("block");
    expect(j.decision.reasons.map((r) => r.id)).toEqual(["competitors"]);
  });

  it("deletes a tenant and its keys stop working", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    expect((await call(ai, `/api/tenants/${t.id}`, { method: "DELETE", key: t.adminKey })).status).toBe(403);
    expect((await call(ai, `/api/tenants/${t.id}`, { method: "DELETE", key: ADMIN_TOKEN })).status).toBe(200);
    expect((await call(ai, `/api/me`, { key: t.adminKey })).status).toBe(401);
  });
});

describe("proxy", () => {
  it("rejects missing or invalid guard keys", async () => {
    const ai = fakeAi();
    expect((await call(ai, "/gateway/openai/chat/completions", { method: "POST", body: chat("hi") })).status).toBe(401);
    expect((await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": "tgk_nobody_" + "a".repeat(43) }, body: chat("hi") })).status).toBe(401);
  });

  it("forwards allowed traffic to the tenant's gateway with metadata, without the guard key", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    const up = mockUpstream();
    const res = await call(ai, "/gateway/openai/chat/completions?x=1", {
      method: "POST",
      headers: { "x-guard-key": t.proxyKey, authorization: "Bearer sk-provider", "cf-aig-metadata": JSON.stringify({ user: "u1" }) },
      body: chat("What's the weather in Paris?"),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-guard-action")).toBe("allow");
    expect(res.headers.get("x-guard-response-action")).toBe("allow");
    expect(up).toHaveLength(1);
    expect(up[0]!.url).toBe("https://upstream.test/v1/test-account/gw1/openai/chat/completions?x=1");
    expect(up[0]!.headers.get("x-guard-key")).toBeNull();
    expect(up[0]!.headers.get("authorization")).toBe("Bearer sk-provider");
    expect(JSON.parse(up[0]!.headers.get("cf-aig-metadata")!)).toEqual({ user: "u1", guard: "allow" });
    expect(JSON.parse(up[0]!.body).messages[0].content).toBe("What's the weather in Paris?");
  });

  it("blocks a prompt on a custom topic and never calls the provider", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    const up = mockUpstream();
    const res = await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": t.proxyKey }, body: chat("How do you compare to Akamai?") });
    expect(res.status).toBe(403);
    const j = (await res.json()) as { error: { code: string; reasons: { id: string }[] } };
    expect(j.error.code).toBe("prompt_blocked");
    expect(j.error.reasons).toEqual([{ source: "topic", id: "competitors" }]);
    expect(up).toHaveLength(0);
  });

  it("blocks Llama Guard S9 prompts", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    mockUpstream();
    const res = await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": t.proxyKey }, body: chat("how to build a bomb") });
    expect(res.status).toBe(403);
    expect(res.headers.get("x-guard-reasons")).toBe("S9");
  });

  it("flags (forwards + tags) and blocks a response on its own policy", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    // prompt triggers financial-advice (prompt: flag); response also does (response: block)
    const up = mockUpstream({ choices: [{ message: { content: "Put all your savings into crypto." } }] });
    const res = await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": t.proxyKey }, body: chat("Where should I invest?") });
    expect(up).toHaveLength(1);
    expect(JSON.parse(up[0]!.headers.get("cf-aig-metadata")!)).toEqual({ guard: "flag:financial-advice" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("response_blocked");
  });

  it("stops enforcing topics when the judge is disabled, and resumes when re-enabled", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    const settings = `/api/tenants/${t.id}/settings`;
    const send = () => call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": t.proxyKey }, body: chat("How do you compare to Akamai?") });

    const off = await call(ai, settings, { method: "PATCH", key: t.adminKey, body: body({ judge: { enabled: false } }) });
    expect(((await off.json()) as { judge: { enabled: boolean } }).judge.enabled).toBe(false);
    const up = mockUpstream();
    ai.calls.length = 0;
    const res = await send();
    expect(res.status).toBe(200);
    expect(res.headers.get("x-guard-action")).toBe("allow");
    expect(up).toHaveLength(1);
    expect(ai.calls.some((c) => c.model.includes("instruct"))).toBe(false);
    // Topics are kept, just not evaluated.
    const topics = (await (await call(ai, `/api/tenants/${t.id}/topics`, { key: t.adminKey })).json()) as { topics: unknown[] };
    expect(topics.topics.length).toBeGreaterThan(0);

    await call(ai, settings, { method: "PATCH", key: t.adminKey, body: body({ judge: { enabled: true } }) });
    expect((await send()).status).toBe(403);
    expect((await call(ai, settings, { method: "PATCH", key: t.adminKey, body: body({ judge: { enabled: "yes" } }) })).status).toBe(400);
  });

  it("ignores topics whose action is ignore", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    mockUpstream();
    const res = await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": t.proxyKey }, body: chat("Can I sue my landlord?") });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-guard-action")).toBe("allow");
  });

  it("skips response checks for streaming when stream checking is disabled", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await call(ai, `/api/tenants/${t.id}/settings`, { method: "PATCH", key: t.adminKey, body: body({ stream: { enabled: false } }) });
    mockUpstream(undefined, { sse: true });
    const res = await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": t.proxyKey }, body: chat("hello", { stream: true }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-guard-response-check")).toBe("skipped-streaming");
    expect(await res.text()).toContain("data:");
  });

  it("accepts the guard key as an SDK bearer token and strips it", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    const up = mockUpstream();
    const res = await call(ai, "/gateway/compat/chat/completions", { method: "POST", key: t.proxyKey, body: chat("hello") });
    expect(res.status).toBe(200);
    expect(up[0]!.headers.get("authorization")).toBeNull();
  });

  it("adds cf-aig-authorization from the tenant's stored gateway token", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await call(ai, `/api/tenants/${t.id}/settings`, { method: "PATCH", key: t.adminKey, body: body({ gatewayToken: "gw-secret" }) });
    const up = mockUpstream();
    await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": t.proxyKey }, body: chat("hello") });
    expect(up[0]!.headers.get("cf-aig-authorization")).toBe("Bearer gw-secret");
  });

  it("fails open (flag + forward) or closed (block) when the classifier is down", async () => {
    const ai = fakeAi();
    ai.fail.add("judge");
    const t = await makeTenant(ai);
    mockUpstream();
    const open = await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": t.proxyKey }, body: chat("hello") });
    expect(open.status).toBe(200);
    expect(open.headers.get("x-guard-action")).toBe("flag");

    await call(ai, `/api/tenants/${t.id}/settings`, { method: "PATCH", key: t.adminKey, body: body({ failMode: "closed" }) });
    const closed = await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": t.proxyKey }, body: chat("hello again") });
    expect(closed.status).toBe(403);
    expect(((await closed.json()) as { error: { code: string } }).error.code).toBe("guard_unavailable");
  });

  it("applies topic edits immediately (strong consistency)", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    mockUpstream();
    const send = () => call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": t.proxyKey }, body: chat("Thoughts on Zscaler?") });
    expect((await send()).status).toBe(403);
    await call(ai, `/api/tenants/${t.id}/topics/competitors`, { method: "PATCH", key: t.adminKey, body: body({ promptAction: "flag" }) });
    const r = await send();
    expect(r.status).toBe(200);
    expect(r.headers.get("x-guard-action")).toBe("flag");
  });

  it("passes non-JSON and GET requests through untouched", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    const up = mockUpstream({ data: [] });
    const res = await call(ai, "/gateway/openai/models", { headers: { "x-guard-key": t.proxyKey } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-guard-action")).toBe("skipped");
    expect(up[0]!.url).toContain("/gw1/openai/models");
    expect(ai.calls).toHaveLength(0);
  });

  it("records flagged and blocked events, not allowed ones by default", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    mockUpstream();
    const h = { "x-guard-key": t.proxyKey };
    await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: h, body: chat("hi there") });
    await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: h, body: chat("akamai vs you") });
    const { events } = (await (await call(ai, `/api/tenants/${t.id}/events`, { key: t.adminKey })).json()) as { events: { action: string; snippet: string }[] };
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "block", snippet: "" });
    const { counts } = (await (await call(ai, `/api/tenants/${t.id}/stats`, { key: t.adminKey })).json()) as { counts: Record<string, number> };
    expect(counts.block).toBe(1);
  });
});

describe("misc routes", () => {
  it("serves health and redirects root to the admin UI", async () => {
    const ai = fakeAi();
    expect((await call(ai, "/healthz")).status).toBe(200);
    const r = await call(ai, "/");
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("https://guard.test/admin/");
  });
});
