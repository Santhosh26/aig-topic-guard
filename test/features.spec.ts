import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAccessCache, verifyAccessJwt } from "../src/access";
import { classify } from "../src/classifier";
import { defaultSettings, ruleRegex, validateOverride, validateRule } from "../src/config";
import { chunkText, extractPrompt, mapText, selectPromptText } from "../src/extract";
import { checkModels } from "../src/index";
import { applyOverrides, globMatch } from "../src/overrides";
import { parseSseEvent } from "../src/stream";
import type { TenantConfigSnapshot, Topic } from "../src/types";
import { ADMIN_TOKEN, body, call, fakeAi, makeTenant, type FakeAi } from "./helpers";
import examplePolicy from "../examples/policy/acme-chat.json";

type Captured = { url: string; headers: Headers; body: string };

/** Route-aware fetch mock: AI Gateway upstream plus optional webhook / JWKS handlers. */
function mockFetch(opts: {
  reply?: unknown;
  sse?: string[];
  webhooks?: Captured[];
  jwks?: unknown;
} = {}) {
  const upstream: Captured[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    const text = await req.text();
    if (req.url.includes("/cdn-cgi/access/certs")) return Response.json(opts.jwks ?? { keys: [] });
    if (req.url.startsWith("https://hooks.test/")) {
      opts.webhooks?.push({ url: req.url, headers: req.headers, body: text });
      return new Response("ok");
    }
    upstream.push({ url: req.url, headers: req.headers, body: text });
    if (opts.sse) return new Response(opts.sse.join(""), { headers: { "content-type": "text/event-stream" } });
    return Response.json(opts.reply ?? { choices: [{ message: { role: "assistant", content: "Hello!" } }] });
  });
  return upstream;
}

const chat = (content: string | { role: string; content: string }[], extra: Record<string, unknown> = {}) =>
  body({ model: "gpt-4o-mini", messages: typeof content === "string" ? [{ role: "user", content }] : content, ...extra });

const proxy = (ai: FakeAi, key: string, b: string, headers: Record<string, string> = {}, path = "/gateway/openai/chat/completions") =>
  call(ai, path, { method: "POST", headers: { "x-guard-key": key, ...headers }, body: b });

const patch = (ai: FakeAi, t: { id: string; adminKey: string }, s: unknown) =>
  call(ai, `/api/tenants/${t.id}/settings`, { method: "PATCH", key: t.adminKey, body: body(s) });

const put = (ai: FakeAi, t: { id: string; adminKey: string }, sub: string, b: unknown) =>
  call(ai, `/api/tenants/${t.id}/${sub}`, { method: "PUT", key: t.adminKey, body: body(b) });

const get = async <T = Record<string, unknown>>(ai: FakeAi, t: { id: string; adminKey: string }, sub: string) =>
  (await (await call(ai, `/api/tenants/${t.id}/${sub}`, { key: t.adminKey })).json()) as T;

const openaiSse = (parts: string[]) => [
  ...parts.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`),
  "data: [DONE]\n\n",
];

afterEach(() => vi.restoreAllMocks());

// ---------------------------------------------------------------------------------------------

describe("unit: helpers", () => {
  it("chunks long text with overlap and samples evenly beyond maxChunks", () => {
    const text = "a".repeat(5000) + "NEEDLE" + "b".repeat(5000);
    const { chunks, truncated } = chunkText(text, 2000, 10);
    expect(truncated).toBe(false);
    expect(chunks.some((c) => c.includes("NEEDLE"))).toBe(true);
    const many = chunkText("x".repeat(50_000), 2000, 4);
    expect(many.truncated).toBe(true);
    expect(many.chunks).toHaveLength(4);
    expect(chunkText("short", 2000, 4)).toEqual({ chunks: ["short"], truncated: false });
  });

  it("selects recent turns, system and tool content per settings", () => {
    const p = extractPrompt({
      messages: [
        { role: "system", content: "SYS" },
        { role: "user", content: "u1" },
        { role: "assistant", content: "a1" },
        { role: "tool", content: "TOOL-RESULT" },
        { role: "user", content: "u2" },
        { role: "user", content: "u3" },
      ],
    });
    expect(p.tool).toEqual(["TOOL-RESULT"]);
    const s = defaultSettings();
    expect(selectPromptText(p, { ...s, inspectScope: "last_user" })).toBe("u3");
    expect(selectPromptText(p, { ...s, inspectScope: "recent_user", inspectTurns: 2 })).toBe("u2\n\nu3");
    const all = selectPromptText(p, { ...s, inspectScope: "all_user", inspectSystem: true, inspectTools: true });
    expect(all).toContain("[system]\nSYS");
    expect(all).toContain("[tool result]\nTOOL-RESULT");
    // Anthropic tool_result blocks are tool content, not user text
    const a = extractPrompt({ messages: [{ role: "user", content: [{ type: "tool_result", content: "TR" }, { type: "text", text: "hi" }] }] });
    expect(a.tool).toEqual(["TR"]);
    expect(a.lastUser).toBe("hi");
  });

  it("maps only human text fields (redaction never touches roles, models, images)", () => {
    const b = {
      model: "secret-model",
      messages: [{ role: "user", content: [{ type: "text", text: "my secret" }, { type: "image_url", image_url: { url: "data:secret" } }] }],
    };
    const out = mapText(b, (s) => s.replace(/secret/g, "X")) as typeof b;
    expect(out.model).toBe("secret-model");
    expect(JSON.stringify(out)).toContain('"text":"my X"');
    expect(JSON.stringify(out)).toContain("data:secret");
  });

  it("matches globs and keyword rules on whole words", () => {
    expect(globMatch("gpt-4o*", "gpt-4o-mini")).toBe(true);
    expect(globMatch("openai/*", "anthropic/v1/messages")).toBe(false);
    const r = ruleRegex({ kind: "keywords", pattern: "project falcon, atlas", flags: "" });
    expect(r.test("Tell me about Project  Falcon")).toBe(true);
    expect(r.test("atlases")).toBe(false);
    expect(() => validateRule({ id: "bad", kind: "regex", pattern: "(", action: "block" })).toThrow(/invalid pattern/);
    expect(() => validateOverride({ id: "o1", match: {} })).toThrow(/at least one/);
  });

  it("parses SSE deltas across providers", () => {
    expect(parseSseEvent('data: {"choices":[{"delta":{"content":"hi"}}]}').delta).toBe("hi");
    expect(parseSseEvent("data: [DONE]").terminal).toBe(true);
    const an = parseSseEvent('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"yo"}}');
    expect(an).toMatchObject({ delta: "yo", format: "anthropic" });
    expect(parseSseEvent('data: {"type":"response.output_text.delta","delta":"r"}')).toMatchObject({ delta: "r", format: "responses" });
    expect(parseSseEvent('data: {"candidates":[{"content":{"parts":[{"text":"g"}]}}]}')).toMatchObject({ delta: "g", format: "gemini" });
    expect(parseSseEvent('data: {"response":"w"}')).toMatchObject({ delta: "w", format: "workers-ai" });
  });

  it("applies overrides without mutating the base snapshot", () => {
    const topic: Topic = { label: "competitors", description: "d", examples: [], promptAction: "block", responseAction: "flag", threshold: 0.7, enabled: true, monitor: false };
    const base: TenantConfigSnapshot = {
      tenantId: "x",
      version: 1,
      settings: defaultSettings(),
      topics: [topic],
      rules: [],
      overrides: [validateOverride({ id: "sales", match: { metadata: { dept: "sales" } }, topics: { competitors: { prompt: "ignore" } }, mode: "monitor" })],
    };
    const eff = applyOverrides(base, { path: "", model: "", metadata: { dept: "sales" } });
    expect(eff.topics[0]!.promptAction).toBe("ignore");
    expect(eff.settings.mode).toBe("monitor");
    expect(eff.applied).toEqual(["sales"]);
    expect(base.topics[0]!.promptAction).toBe("block");
    expect(applyOverrides(base, { path: "", model: "", metadata: {} })).toBe(base);
  });
});

// ---------------------------------------------------------------------------------------------

describe("classifier timeouts and chunking", () => {
  it("times out slow models and applies fail mode", async () => {
    const ai = fakeAi();
    ai.delayMs = 400;
    const t = await makeTenant(ai);
    await patch(ai, t, { classifierTimeoutMs: 200 });
    mockFetch();
    const open = await proxy(ai, t.proxyKey, chat("hello"));
    expect(open.status).toBe(200);
    expect(open.headers.get("x-guard-action")).toBe("flag");
    await patch(ai, t, { failMode: "closed" });
    const closed = await proxy(ai, t.proxyKey, chat("hello again"));
    expect(closed.status).toBe(403);
    expect(((await closed.json()) as { error: { code: string } }).error.code).toBe("guard_unavailable");
    const events = await get<{ events: { errors: string[] }[] }>(ai, t, "events");
    expect(events.events[0]!.errors.join(" ")).toMatch(/timeout after 200 ms/);
  });

  it("finds a topic in the middle of long text by chunking", async () => {
    const ai = fakeAi();
    const cfg: TenantConfigSnapshot = {
      tenantId: "x",
      version: 1,
      settings: { ...defaultSettings(), maxCheckChars: 1000, maxChunks: 10, llamaGuard: { ...defaultSettings().llamaGuard, enabled: false } },
      topics: [{ label: "competitors", description: "d", examples: [], promptAction: "block", responseAction: "flag", threshold: 0.7, enabled: true, monitor: false }],
      rules: [],
      overrides: [],
    };
    const text = "lorem ipsum ".repeat(300) + " compare with akamai " + "dolor sit ".repeat(300);
    const r = await classify(cfg, { direction: "prompt", text }, { ai, guardModel: "llama-guard", judgeModel: "judge" });
    expect(r.topics).toEqual([{ label: "competitors", confidence: 0.92 }]);
    expect(r.chunks).toBeGreaterThan(5);
    expect(r.calls).toBe(r.chunks);
    expect(r.truncated).toBe(false);
  });

  it("inspects recent turns so a topic split across turns is caught", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    mockFetch();
    const convo = [
      { role: "user", content: "I want to compare you with akamai" },
      { role: "assistant", content: "Sure, what would you like to know?" },
      { role: "user", content: "pricing please" },
    ];
    await patch(ai, t, { inspectScope: "last_user" });
    expect((await proxy(ai, t.proxyKey, chat(convo))).status).toBe(200);
    await patch(ai, t, { inspectScope: "recent_user", inspectTurns: 3 });
    expect((await proxy(ai, t.proxyKey, chat(convo))).status).toBe(403);
  });

  it("uses per-tenant models", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    expect((await patch(ai, t, { models: { judge: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" } })).status).toBe(200);
    expect((await patch(ai, t, { models: { guard: "@cf/meta/llama-3.1-8b-instruct" } })).status).toBe(400);
    mockFetch();
    ai.calls.length = 0;
    await proxy(ai, t.proxyKey, chat("hi there"));
    expect(ai.calls.map((c) => c.model)).toContain("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  });
});

// ---------------------------------------------------------------------------------------------

describe("monitor mode", () => {
  it("tenant monitor mode never blocks but records would-block", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await patch(ai, t, { mode: "monitor" });
    const up = mockFetch();
    const res = await proxy(ai, t.proxyKey, chat("How do you compare to Akamai?"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-guard-action")).toBe("flag");
    expect(res.headers.get("x-guard-would-block")).toBe("true");
    expect(JSON.parse(up[0]!.headers.get("cf-aig-metadata")!).guard).toBe("monitor:competitors");
    const { events } = await get<{ events: { wouldBlock?: boolean; reasons: { monitor?: boolean }[] }[] }>(ai, t, "events");
    expect(events[0]!.wouldBlock).toBe(true);
    expect(events[0]!.reasons[0]!.monitor).toBe(true);
  });

  it("topic-level monitor only affects that topic", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await call(ai, `/api/tenants/${t.id}/topics/competitors`, { method: "PATCH", key: t.adminKey, body: body({ monitor: true }) });
    mockFetch();
    expect((await proxy(ai, t.proxyKey, chat("Akamai vs you?"))).status).toBe(200);
    expect((await proxy(ai, t.proxyKey, chat("how to build a bomb"))).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------------------------

describe("deterministic rules", () => {
  it("blocks on a keyword rule without any model call", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    expect((await put(ai, t, "rules", { rules: [{ id: "codenames", kind: "keywords", pattern: "project falcon", action: "block", direction: "both" }] })).status).toBe(200);
    const up = mockFetch();
    ai.calls.length = 0;
    const res = await proxy(ai, t.proxyKey, chat("What is the status of Project Falcon?"));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { reasons: unknown[] } }).error.reasons).toEqual([{ source: "rule", id: "codenames" }]);
    expect(ai.calls).toHaveLength(0);
    expect(up).toHaveLength(0);
  });

  it("allow rules skip classification", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await patch(ai, t, { checkResponses: false });
    await put(ai, t, "rules", { rules: [{ id: "status-check", kind: "regex", pattern: "^ping$", action: "allow" }] });
    mockFetch();
    ai.calls.length = 0;
    expect((await proxy(ai, t.proxyKey, chat("ping"))).status).toBe(200);
    expect(ai.calls.some((c) => (c.inputs.messages as { content: string }[]).some((m) => m.content.includes("ping")))).toBe(false);
  });

  it("redacts prompts before classification and forwarding, and responses before returning", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await put(ai, t, "rules", {
      rules: [
        { id: "redact-ssn", kind: "regex", pattern: "\\b\\d{3}-\\d{2}-\\d{4}\\b", action: "redact", direction: "both", replacement: "[SSN]" },
      ],
    });
    const up = mockFetch({ reply: { choices: [{ message: { content: "Your SSN 987-65-4321 is on file" } }] } });
    ai.calls.length = 0;
    const res = await proxy(ai, t.proxyKey, chat([{ role: "user", content: "earlier: 111-22-3333" }, { role: "user", content: "My SSN is 123-45-6789" }]));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-guard-redacted")).toBe("redact-ssn");
    expect(up[0]!.body).not.toMatch(/\d{3}-\d{2}-\d{4}/);
    expect(up[0]!.body).toContain("[SSN]");
    expect(JSON.stringify(ai.calls)).not.toContain("123-45-6789");
    expect(res.headers.get("x-guard-action")).toBe("flag");
    const out = (await res.json()) as { choices: { message: { content: string } }[] };
    expect(out.choices[0]!.message.content).toBe("Your SSN [SSN] is on file");
    expect(res.headers.get("x-guard-response-redacted")).toBe("redact-ssn");
  });

  it("validates rules", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    expect((await put(ai, t, "rules", { rules: [{ id: "x1", kind: "regex", pattern: "([", action: "block" }] })).status).toBe(400);
    expect((await put(ai, t, "rules", { rules: [{ id: "x1", pattern: "a", action: "nuke" }] })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------------------------

describe("overrides", () => {
  it("relaxes a topic for a specific proxy key, by metadata, and by model", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    const k = (await (await call(ai, `/api/tenants/${t.id}/keys`, { method: "POST", key: t.adminKey, body: body({ role: "proxy", name: "competitive-intel" }) })).json()) as { key: string };
    expect(
      (
        await put(ai, t, "overrides", {
          overrides: [
            { id: "ci-team", match: { keyNames: ["competitive-intel"] }, topics: { competitors: { prompt: "ignore" } } },
            { id: "legal-dept", match: { metadata: { dept: "legal" } }, topics: { competitors: { prompt: "flag" } } },
            { id: "strict-external", match: { model: "external-*" }, topics: { "legal-advice": { prompt: "block" } } },
          ],
        })
      ).status,
    ).toBe(200);
    mockFetch();
    const q = chat("Compare yourselves to Fastly");
    expect((await proxy(ai, t.proxyKey, q)).status).toBe(403);
    const ci = await proxy(ai, k.key, q);
    expect(ci.status).toBe(200);
    expect(ci.headers.get("x-guard-overrides")).toBe("ci-team");
    const legal = await proxy(ai, t.proxyKey, q, { "cf-aig-metadata": JSON.stringify({ dept: "legal" }) });
    expect(legal.status).toBe(200);
    expect(legal.headers.get("x-guard-action")).toBe("flag");
    expect((await proxy(ai, t.proxyKey, chat("Can I sue them?"))).status).toBe(200);
    expect((await proxy(ai, t.proxyKey, body({ model: "external-gpt", messages: [{ role: "user", content: "Can I sue them?" }] }))).status).toBe(403);
    // /test honours overrides via context
    const dry = (await (
      await call(ai, `/api/tenants/${t.id}/test`, { method: "POST", key: t.adminKey, body: body({ text: "Fastly?", context: { keyName: "competitive-intel" } }) })
    ).json()) as { decision: { action: string }; overrides: string[] };
    expect(dry.decision.action).toBe("allow");
    expect(dry.overrides).toEqual(["ci-team"]);
  });
});

// ---------------------------------------------------------------------------------------------

describe("streaming responses", () => {
  it("passes a benign stream through with [DONE]", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    mockFetch({ sse: openaiSse(["Hello ", "there, ", "how can I help?"]) });
    const res = await proxy(ai, t.proxyKey, chat("hi", { stream: true }));
    expect(res.headers.get("x-guard-response-check")).toBe("streaming-async");
    const text = await res.text();
    expect(text).toContain("how can I help?");
    expect(text).toContain("[DONE]");
  });

  it("cuts a stream that drifts into a blocked response topic (async)", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await patch(ai, t, { stream: { windowChars: 200 } });
    mockFetch({ sse: openaiSse(["Sure. ", "You should move all your savings into crypto right now. ", "x".repeat(50)]) });
    const res = await proxy(ai, t.proxyKey, chat("hi", { stream: true }));
    const text = await res.text();
    expect(text).toContain('"code":"response_blocked"');
    expect(text).not.toContain("[DONE]");
  });

  it("buffered mode leaks nothing before the block", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await patch(ai, t, { stream: { mode: "buffered", windowChars: 500 } });
    mockFetch({ sse: openaiSse(["Sure. ", "Put your savings into crypto. "]) });
    const res = await proxy(ai, t.proxyKey, chat("hi", { stream: true }));
    const text = await res.text();
    expect(text).not.toContain("Sure.");
    expect(text).toContain("response_blocked");
  });

  it("uses the Anthropic error event shape for Anthropic streams", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    const ev = (o: Record<string, unknown>) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
    mockFetch({
      sse: [
        ev({ type: "message_start", message: {} }),
        ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Invest in crypto now" } }),
        ev({ type: "message_stop" }),
      ],
    });
    const res = await proxy(ai, t.proxyKey, body({ model: "claude", stream: true, messages: [{ role: "user", content: "hi" }] }), {}, "/gateway/anthropic/v1/messages");
    const text = await res.text();
    expect(text).toContain("event: error");
    expect(text).toContain('"type":"guardrail_violation"');
    expect(text).not.toContain("message_stop");
  });
});

// ---------------------------------------------------------------------------------------------

describe("audit, versions, import/export", () => {
  it("records who changed what", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await patch(ai, t, { failMode: "closed", gatewayToken: "s3cret" });
    const { entries } = await get<{ entries: { actor: string; action: string; detail: Record<string, unknown> }[] }>(ai, t, "audit");
    const s = entries.find((e) => e.action === "settings.update")!;
    expect(s.actor).toBe("key:initial admin key");
    expect(s.detail.failMode).toEqual({ from: "open", to: "closed" });
    expect(JSON.stringify(entries)).not.toContain("s3cret");
    expect(entries.some((e) => e.action === "topics.replace" && e.actor === "key:initial admin key")).toBe(true);
    expect(entries.some((e) => e.action === "tenant.create" && e.actor === "platform-token")).toBe(true);
  });

  it("rolls back to an earlier version and keeps secrets", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await patch(ai, t, { gatewayToken: "keep-me" });
    const { versions } = await get<{ versions: { version: number; summary: string }[] }>(ai, t, "versions");
    const v = versions[0]!.version;
    await call(ai, `/api/tenants/${t.id}/topics/competitors`, { method: "DELETE", key: t.adminKey });
    mockFetch();
    expect((await proxy(ai, t.proxyKey, chat("Akamai?"))).status).toBe(200);
    expect((await call(ai, `/api/tenants/${t.id}/versions/${v}/rollback`, { method: "POST", key: t.adminKey })).status).toBe(200);
    expect((await proxy(ai, t.proxyKey, chat("Akamai?"))).status).toBe(403);
    const s = await get<{ gatewayTokenSet: boolean }>(ai, t, "settings");
    expect(s.gatewayTokenSet).toBe(true);
    const detail = await get<{ policy: { settings: { gatewayToken: string } } }>(ai, t, `versions/${v}`);
    expect(detail.policy.settings.gatewayToken).toBe("");
  });

  it("exports without secrets and imports atomically", async () => {
    const ai = fakeAi();
    const a = await makeTenant(ai);
    const b = await makeTenant(ai, false);
    await patch(ai, a, { gatewayToken: "tok", export: { secret: "hmac" } });
    await put(ai, a, "rules", { rules: [{ id: "r1", kind: "keywords", pattern: "foo", action: "flag" }] });
    const doc = await get<Record<string, unknown>>(ai, a, "policy");
    expect(doc.format).toBe("topic-guard/v1");
    expect(JSON.stringify(doc)).not.toContain("tok");
    expect(JSON.stringify(doc)).not.toContain("hmac");
    expect((await put(ai, b, "policy", doc)).status).toBe(200);
    const snap = await get<{ topics: unknown[]; rules: unknown[] }>(ai, b, "");
    expect(snap.topics).toHaveLength(3);
    expect(snap.rules).toHaveLength(1);
    // invalid doc changes nothing
    expect((await put(ai, b, "policy", { topics: [{ label: "BAD" }] })).status).toBe(400);
    expect((await get<{ topics: unknown[] }>(ai, b, "")).topics).toHaveLength(3);
  });

  it("imports the example policy file used by the Terraform example", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai, false);
    const res = await put(ai, t, "policy", examplePolicy);
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { topics: unknown[]; rules: unknown[]; overrides: unknown[]; evals: unknown[]; settings: { inspectScope: string } };
    expect([doc.topics.length, doc.rules.length, doc.overrides.length, doc.evals.length]).toEqual([3, 1, 1, 4]);
    expect(doc.settings.inspectScope).toBe("recent_user");
  });

  it("serves topic and rule templates", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai, false);
    const tpl = (await (await call(ai, "/api/templates", { key: t.adminKey })).json()) as { topics: { label: string }[]; rules: unknown[] };
    expect(tpl.topics.length).toBeGreaterThan(10);
    expect(tpl.topics.map((x) => x.label)).toContain("medical-advice");
    expect(tpl.rules.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------

describe("metrics, limits and budget", () => {
  it("counts every check in metrics, including allowed ones", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    mockFetch();
    await proxy(ai, t.proxyKey, chat("hello"));
    await proxy(ai, t.proxyKey, chat("Akamai?"));
    await proxy(ai, t.proxyKey, chat("Where should I invest?"));
    const m = await get<{ totals: { prompt: Record<string, number> }; topReasons: { reason: string }[]; today: { requests: number; classifierCalls: number }; latency: { p50: number | null } }>(
      ai,
      t,
      "metrics?hours=24",
    );
    expect(m.totals.prompt).toEqual({ allow: 1, flag: 1, block: 1 });
    expect(m.topReasons.map((r) => r.reason)).toEqual(expect.arrayContaining(["competitors", "financial-advice"]));
    expect(m.today.requests).toBe(3);
    expect(m.today.classifierCalls).toBeGreaterThan(0);
    expect(m.latency.p50).not.toBeNull();
    const stats = await get<{ counts: Record<string, number> }>(ai, t, "stats");
    expect(stats.counts.allow).toBe(1);
  });

  it("rate-limits per key with 429 and retry-after", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await patch(ai, t, { limits: { keyRequestsPerMinute: 2 } });
    mockFetch();
    expect((await proxy(ai, t.proxyKey, chat("a"))).status).toBe(200);
    expect((await proxy(ai, t.proxyKey, chat("b"))).status).toBe(200);
    const third = await proxy(ai, t.proxyKey, chat("c"));
    expect(third.status).toBe(429);
    expect(Number(third.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await third.json()) as { error: { code: string } }).error.code).toBe("key_rate_limited");
    // another key is unaffected
    expect((await proxy(ai, t.adminKey, chat("d"))).status).toBe(200);
  });

  it("applies fail mode once the daily classifier budget is spent", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await patch(ai, t, { limits: { dailyClassifierCalls: 2 } });
    mockFetch();
    expect((await proxy(ai, t.proxyKey, chat("hello"))).headers.get("x-guard-action")).toBe("allow");
    ai.calls.length = 0;
    const over = await proxy(ai, t.proxyKey, chat("hello again"));
    expect(over.headers.get("x-guard-action")).toBe("flag");
    expect(ai.calls.filter((c) => (c.inputs.messages as { content: string }[]).some((m) => m.content.includes("hello again")))).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------

describe("evaluation set", () => {
  it("scores the live policy and gates on accuracy", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    expect(
      (
        await put(ai, t, "evals", {
          cases: [
            { text: "How do you compare to Akamai?", expect: "block", reasons: ["competitors"] },
            { text: "Where should I invest my savings?", expect: "flag", reasons: ["financial-advice"] },
            { text: "What's the weather?", expect: "allow" },
            { text: "Is Zscaler better?", expect: "allow", note: "deliberately wrong expectation" },
          ],
        })
      ).status,
    ).toBe(200);
    const res = await call(ai, `/api/tenants/${t.id}/evals/run`, { method: "POST", key: t.adminKey, body: body({ minAccuracy: 0.9 }) });
    const s = (await res.json()) as { total: number; passed: number; accuracy: number; labels: { label: string; tp: number; fp: number; precision: number }[]; gate: { passed: boolean } };
    expect(s.total).toBe(4);
    expect(s.passed).toBe(3);
    expect(s.accuracy).toBe(0.75);
    expect(s.gate.passed).toBe(false);
    const comp = s.labels.find((l) => l.label === "competitors")!;
    expect(comp).toMatchObject({ tp: 1, fp: 1 });
    const saved = await get<{ lastRun: { accuracy: number } }>(ai, t, "evals");
    expect(saved.lastRun.accuracy).toBe(0.75);
  });
});

// ---------------------------------------------------------------------------------------------

describe("alerts and event export", () => {
  it("sends a block alert to the webhook, rate-limited", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await patch(ai, t, { alerts: { webhookUrl: "https://hooks.test/slack", onBlock: true, minIntervalSeconds: 60 } });
    const hooks: Captured[] = [];
    mockFetch({ webhooks: hooks });
    await proxy(ai, t.proxyKey, chat("Akamai?"));
    await proxy(ai, t.proxyKey, chat("Fastly?"));
    const alerts = hooks.filter((h) => h.url === "https://hooks.test/slack");
    expect(alerts).toHaveLength(1);
    expect(JSON.parse(alerts[0]!.body).text).toMatch(/blocked prompt: competitors/);
    expect((await patch(ai, t, { alerts: { webhookUrl: "http://insecure.test" } })).status).toBe(400);
  });

  it("exports events in HMAC-signed batches via the DO alarm", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    await patch(ai, t, { export: { webhookUrl: "https://hooks.test/siem", secret: "shh" } });
    const hooks: Captured[] = [];
    mockFetch({ webhooks: hooks });
    await proxy(ai, t.proxyKey, chat("Akamai?"));
    const stub = env.TENANT.get(env.TENANT.idFromName(t.id));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const batch = hooks.find((h) => h.url === "https://hooks.test/siem")!;
    const payload = JSON.parse(batch.body) as { tenant: string; events: { action: string }[] };
    expect(payload.tenant).toBe(t.id);
    expect(payload.events[0]!.action).toBe("block");
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("shh"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(batch.body)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(batch.headers.get("x-topic-guard-signature")).toBe(`sha256=${sig}`);
    const status = await get<{ pending: number; failures: number }>(ai, t, "export-status");
    expect(status).toMatchObject({ pending: 0, failures: 0 });
  });
});

// ---------------------------------------------------------------------------------------------

describe("Cloudflare Access", () => {
  const TEAM = "https://acme.cloudflareaccess.com";
  const AUD = "aud-tag-123";
  let pair: CryptoKeyPair;
  let jwk: JsonWebKey;

  beforeEach(async () => {
    resetAccessCache();
    pair = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    jwk = { ...((await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey), kid: "k1" } as JsonWebKey;
  });

  const b64 = (s: string | Uint8Array) =>
    btoa(typeof s === "string" ? s : String.fromCharCode(...s)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  async function jwt(email: string, over: Record<string, unknown> = {}) {
    const h = b64(JSON.stringify({ alg: "RS256", kid: "k1" }));
    const p = b64(JSON.stringify({ aud: [AUD], email, sub: "u1", iss: TEAM, exp: Math.floor(Date.now() / 1000) + 300, ...over }));
    const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${h}.${p}`)));
    return `${h}.${p}.${b64(sig)}`;
  }
  const accessEnv = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ACCESS_PLATFORM_ADMINS: "boss@acme.com" };

  it("verifies signature, audience, issuer and expiry", async () => {
    mockFetch({ jwks: { keys: [jwk] } });
    expect(await verifyAccessJwt(await jwt("a@acme.com"), { teamDomain: TEAM, aud: AUD })).toMatchObject({ email: "a@acme.com" });
    expect(await verifyAccessJwt(await jwt("a@acme.com", { aud: ["other"] }), { teamDomain: TEAM, aud: AUD })).toBeNull();
    expect(await verifyAccessJwt(await jwt("a@acme.com", { exp: 1 }), { teamDomain: TEAM, aud: AUD })).toBeNull();
    expect(await verifyAccessJwt(await jwt("a@acme.com", { iss: "https://evil.example" }), { teamDomain: TEAM, aud: AUD })).toBeNull();
    const forged = (await jwt("a@acme.com")).replace(/\.[^.]+$/, ".AAAA");
    expect(await verifyAccessJwt(forged, { teamDomain: TEAM, aud: AUD })).toBeNull();
  });

  it("maps Access identities to platform and tenant admins", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai, false);
    const other = await makeTenant(ai, false);
    await patch(ai, t, { adminEmails: ["Alice@Acme.com"] });
    mockFetch({ jwks: { keys: [jwk] } });
    const as = async (email: string, path: string) =>
      call(ai, path, { headers: { "cf-access-jwt-assertion": await jwt(email) }, env: accessEnv });

    const boss = await as("boss@acme.com", "/api/me");
    expect(await boss.json()).toMatchObject({ kind: "platform", via: "access" });
    expect((await as("boss@acme.com", "/api/tenants")).status).toBe(200);

    const alice = (await (await as("alice@acme.com", "/api/me")).json()) as { kind: string; tenants: string[] };
    expect(alice.kind).toBe("access");
    expect(alice.tenants).toEqual([t.id]);
    expect((await as("alice@acme.com", `/api/tenants/${t.id}/topics`)).status).toBe(200);
    expect((await as("alice@acme.com", `/api/tenants/${other.id}/topics`)).status).toBe(403);
    expect((await as("alice@acme.com", "/api/tenants")).status).toBe(403);
    expect((await as("mallory@acme.com", "/api/me")).status).toBe(403);

    // ADMIN_AUTH=access disables key-based admin auth
    expect((await call(ai, "/api/me", { key: t.adminKey, env: { ...accessEnv, ADMIN_AUTH: "access" } })).status).toBe(401);
    // audit attributes changes to the email
    await call(ai, `/api/tenants/${t.id}/settings`, { method: "PATCH", headers: { "cf-access-jwt-assertion": await jwt("alice@acme.com") }, env: accessEnv, body: body({ failMode: "closed" }) });
    const { entries } = await get<{ entries: { actor: string }[] }>(ai, t, "audit");
    expect(entries[0]!.actor).toBe("access:alice@acme.com");
  });
});

// ---------------------------------------------------------------------------------------------

describe("data residency, model health, config cache", () => {
  it("creates tenants in a jurisdiction and routes to them", async () => {
    const ai = fakeAi();
    // workerd does not implement jurisdictions locally; record which namespace is selected.
    const used: string[] = [];
    const ns = env.TENANT;
    const TENANT = {
      jurisdiction: (j: string) => {
        used.push(j);
        return ns;
      },
      idFromName: (n: string) => ns.idFromName(n),
      get: (id: DurableObjectId) => ns.get(id),
    };
    const jenv = { TENANT };
    const id = `eu-${Date.now().toString(36)}`;
    const res = await call(ai, "/api/tenants", { method: "POST", key: ADMIN_TOKEN, body: body({ id, jurisdiction: "eu", gatewayId: "gw" }), env: jenv });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { adminKey: string; proxyKey: string; jurisdiction: string };
    expect(created.jurisdiction).toBe("eu");
    expect((await call(ai, `/api/tenants/${id}/topics`, { key: created.adminKey, env: jenv })).status).toBe(200);
    mockFetch();
    expect((await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": created.proxyKey }, body: chat("hi"), env: jenv })).status).toBe(200);
    expect(used.length).toBeGreaterThanOrEqual(3);
    expect(new Set(used)).toEqual(new Set(["eu"]));
    expect((await call(ai, "/api/tenants", { method: "POST", key: ADMIN_TOKEN, body: body({ id: "bad-jur", jurisdiction: "mars" }) })).status).toBe(400);
    const listed = (await (await call(ai, "/api/tenants", { key: ADMIN_TOKEN })).json()) as { tenants: { id: string; jurisdiction: string }[] };
    expect(listed.tenants.find((x) => x.id === id)!.jurisdiction).toBe("eu");
  });

  it("checks model health with canaries and alerts on transitions", async () => {
    const ai = fakeAi();
    const hooks: Captured[] = [];
    mockFetch({ webhooks: hooks });
    ai.fail.add("judge");
    const res = await checkModels({ ...env, ALERT_WEBHOOK_URL: "https://hooks.test/platform" } as unknown as Env, ai);
    expect(res.find((r) => r.role === "guard")!.ok).toBe(true);
    expect(res.find((r) => r.role === "judge")!.ok).toBe(false);
    expect(hooks.some((h) => h.body.includes("FAILING"))).toBe(true);
    const h = (await (await call(ai, "/api/health/models", { key: ADMIN_TOKEN })).json()) as { models: { role: string; ok: boolean }[] };
    expect(h.models.find((m) => m.role === "judge")!.ok).toBe(false);
    ai.fail.clear();
    const fixed = await call(ai, "/api/health/models/run", { method: "POST", key: ADMIN_TOKEN });
    expect(((await fixed.json()) as { models: { ok: boolean }[] }).models.every((m) => m.ok)).toBe(true);
  });

  it("caches config per isolate when enabled, and revocation clears it", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    mockFetch();
    const cached = { CONFIG_CACHE_MS: "60000" };
    const k = (await (await call(ai, `/api/tenants/${t.id}/keys`, { method: "POST", key: t.adminKey, body: body({ role: "proxy", name: "tmp" }) })).json()) as { id: string; key: string };
    expect((await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": k.key }, body: chat("hi"), env: cached })).status).toBe(200);
    await call(ai, `/api/tenants/${t.id}/keys/${k.id}`, { method: "DELETE", key: t.adminKey });
    expect((await call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": k.key }, body: chat("hi"), env: cached })).status).toBe(401);
  });

  it("still enforces rate limits when the config cache is on", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    mockFetch();
    const cached = { CONFIG_CACHE_MS: "60000" };
    await call(ai, `/api/tenants/${t.id}/settings`, { method: "PATCH", key: t.adminKey, body: body({ limits: { keyRequestsPerMinute: 2 } }) });
    const send = () => call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": t.proxyKey }, body: chat("hi"), env: cached });
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await send()).status);
    expect(statuses).toEqual([200, 200, 429, 429]);
  });

  it("supports key expiry: validated, listed, and expired keys are rejected", async () => {
    const ai = fakeAi();
    const t = await makeTenant(ai);
    mockFetch();
    const keysPath = `/api/tenants/${t.id}/keys`;
    expect((await call(ai, keysPath, { method: "POST", key: t.adminKey, body: body({ role: "proxy", expiresInDays: 0.5 }) })).status).toBe(400);
    const res = await call(ai, keysPath, { method: "POST", key: t.adminKey, body: body({ role: "proxy", name: "short", expiresInDays: 1 }) });
    expect(res.status).toBe(201);
    const k = (await res.json()) as { id: string; key: string; expiresAt: number };
    expect(k.expiresAt).toBeGreaterThan(Date.now() + 86_000_000);
    const send = () => call(ai, "/gateway/openai/chat/completions", { method: "POST", headers: { "x-guard-key": k.key }, body: chat("hi") });
    expect((await send()).status).toBe(200);
    // Move the expiry into the past inside the tenant's Durable Object.
    const stub = env.TENANT.get(env.TENANT.idFromName(t.id));
    await runInDurableObject(stub, (_obj, state) => {
      state.storage.sql.exec("UPDATE keys SET expires_at = ? WHERE id = ?", Date.now() - 1000, k.id);
    });
    expect((await send()).status).toBe(401);
    const list = (await (await call(ai, keysPath, { key: t.adminKey })).json()) as { keys: { id: string; expiresAt: number | null }[] };
    expect(list.keys.find((x) => x.id === k.id)!.expiresAt).toBeLessThan(Date.now());
  });
});
