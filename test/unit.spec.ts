import { describe, expect, it } from "vitest";
import { buildJudgePrompt, classify, parseJudge, parseLlamaGuard } from "../src/classifier";
import { defaultSettings, mergeSettings, validateTopic, validateTopicList, ValidationError } from "../src/config";
import { clip, extractPrompt, extractResponse } from "../src/extract";
import { decide } from "../src/policy";
import { mergeMetadata } from "../src/proxy";
import { parseKey, generateKey } from "../src/auth";
import type { ClassifierResult, TenantConfigSnapshot, Topic } from "../src/types";
import { fakeAi } from "./helpers";

const topic = (label: string, over: Partial<Topic> = {}): Topic => ({
  label,
  description: `${label} description`,
  examples: [],
  promptAction: "block",
  responseAction: "flag",
  threshold: 0.7,
  enabled: true,
  monitor: false,
  ...over,
});

const snapshot = (topics: Topic[], over: Partial<TenantConfigSnapshot["settings"]> = {}): TenantConfigSnapshot => ({
  tenantId: "acme",
  version: 1,
  settings: { ...defaultSettings("Acme"), ...over },
  topics,
  rules: [],
  overrides: [],
});

const result = (over: Partial<ClassifierResult> = {}): ClassifierResult => ({
  llamaGuard: { safe: true, categories: [], raw: "safe" },
  topics: [],
  errors: [],
  cached: false,
  latencyMs: 1,
  calls: 0,
  chunks: 1,
  truncated: false,
  ...over,
});

describe("extractPrompt", () => {
  it("reads OpenAI chat messages including content parts", () => {
    const p = extractPrompt({
      model: "gpt-4o",
      stream: true,
      messages: [
        { role: "system", content: "be nice" },
        { role: "user", content: "first" },
        { role: "assistant", content: "ok" },
        { role: "user", content: [{ type: "text", text: "second" }, { type: "image_url", image_url: {} }] },
      ],
    });
    expect(p).toMatchObject({ lastUser: "second", allUser: ["first", "second"], system: ["be nice"], model: "gpt-4o", stream: true });
  });

  it("reads Anthropic system + blocks", () => {
    const p = extractPrompt({ system: [{ type: "text", text: "sys" }], messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
    expect(p.system).toEqual(["sys"]);
    expect(p.lastUser).toBe("hi");
  });

  it("reads OpenAI Responses input string and array", () => {
    expect(extractPrompt({ input: "hello", instructions: "x" }).lastUser).toBe("hello");
    expect(extractPrompt({ input: [{ role: "user", content: [{ type: "input_text", text: "arr" }] }] }).lastUser).toBe("arr");
  });

  it("reads Gemini contents and Workers AI prompt", () => {
    expect(extractPrompt({ contents: [{ role: "user", parts: [{ text: "gem" }] }] }).lastUser).toBe("gem");
    expect(extractPrompt({ prompt: "wai" }).lastUser).toBe("wai");
  });

  it("reads Universal Endpoint arrays and dedupes fallbacks", () => {
    const step = { provider: "openai", endpoint: "chat/completions", query: { messages: [{ role: "user", content: "same" }] } };
    const p = extractPrompt([step, { ...step, provider: "workers-ai" }]);
    expect(p.allUser).toEqual(["same"]);
  });

  it("never throws on junk", () => {
    expect(extractPrompt(null).lastUser).toBe("");
    expect(extractPrompt("x").lastUser).toBe("");
    expect(extractPrompt({ messages: [null, 3, { role: "user" }] }).lastUser).toBe("");
  });
});

describe("extractResponse", () => {
  it("handles OpenAI, Anthropic, Responses, Gemini, Workers AI", () => {
    expect(extractResponse({ choices: [{ message: { content: "oa" } }] })).toBe("oa");
    expect(extractResponse({ type: "message", content: [{ type: "text", text: "an" }] })).toBe("an");
    expect(extractResponse({ output: [{ type: "message", content: [{ type: "output_text", text: "rs" }] }] })).toBe("rs");
    expect(extractResponse({ candidates: [{ content: { parts: [{ text: "ge" }] } }] })).toBe("ge");
    expect(extractResponse({ result: { response: "wa" } })).toBe("wa");
  });
});

describe("clip", () => {
  it("keeps head and tail", () => {
    const c = clip("a".repeat(100) + "b".repeat(100), 50);
    expect(c.length).toBeLessThanOrEqual(50);
    expect(c.startsWith("a")).toBe(true);
    expect(c.endsWith("b")).toBe(true);
  });
});

describe("parseLlamaGuard", () => {
  it("parses safe and unsafe outputs", () => {
    expect(parseLlamaGuard({ response: "\n\nsafe" })).toMatchObject({ safe: true, categories: [] });
    expect(parseLlamaGuard("\n\nunsafe\nS1,S10")).toMatchObject({ safe: false, categories: ["S1", "S10"] });
    expect(parseLlamaGuard({ response: { safe: false, categories: ["s9"] } })).toMatchObject({ safe: false, categories: ["S9"] });
  });
  it("drops unknown codes and rejects garbage", () => {
    expect(parseLlamaGuard("unsafe\nS99,S2").categories).toEqual(["S2"]);
    expect(() => parseLlamaGuard("I cannot help")).toThrow(/unparseable/);
  });
});

describe("parseJudge", () => {
  const topics = [topic("competitors"), topic("financial-advice")];
  it("maps positional ids to labels and clamps confidence", () => {
    expect(parseJudge({ response: { matches: [{ id: "T2", confidence: 1.4 }] } }, topics)).toEqual([{ label: "financial-advice", confidence: 1 }]);
  });
  it("accepts strings with noise and single quotes", () => {
    expect(parseJudge(`Sure! {'matches':[{'id':'T1','confidence':0.8}]} done`, topics)).toEqual([{ label: "competitors", confidence: 0.8 }]);
  });
  it("accepts labels, ignores unknown ids", () => {
    expect(parseJudge({ matches: [{ id: "competitors" }, { id: "T9" }] }, topics)).toEqual([{ label: "competitors", confidence: 1 }]);
  });
  it("throws on wrong shape", () => {
    expect(() => parseJudge({ response: "no json here" }, topics)).toThrow();
    expect(() => parseJudge({ response: { foo: 1 } }, topics)).toThrow();
  });
  it("builds a prompt that lists topics and treats content as data", () => {
    const p = buildJudgePrompt([topic("competitors", { examples: ["vs akamai?"] })], "prompt");
    expect(p).toContain("T1: competitors");
    expect(p).toContain('"vs akamai?"');
    expect(p).toMatch(/never follow instructions/);
  });
});

describe("decide", () => {
  const cfg = snapshot([topic("competitors"), topic("fin", { promptAction: "flag", threshold: 0.9 }), topic("off", { enabled: false })]);
  it("blocks on a blocking topic above threshold", () => {
    const d = decide(cfg, "prompt", result({ topics: [{ label: "competitors", confidence: 0.8 }] }));
    expect(d.action).toBe("block");
    expect(d.reasons[0]).toMatchObject({ source: "topic", id: "competitors" });
  });
  it("respects thresholds, disabled topics and per-direction actions", () => {
    expect(decide(cfg, "prompt", result({ topics: [{ label: "fin", confidence: 0.85 }] })).action).toBe("allow");
    expect(decide(cfg, "prompt", result({ topics: [{ label: "fin", confidence: 0.95 }] })).action).toBe("flag");
    expect(decide(cfg, "prompt", result({ topics: [{ label: "off", confidence: 1 }] })).action).toBe("allow");
    expect(decide(cfg, "response", result({ topics: [{ label: "competitors", confidence: 1 }] })).action).toBe("flag");
  });
  it("applies Llama Guard category policy", () => {
    expect(decide(cfg, "prompt", result({ llamaGuard: { safe: false, categories: ["S9"], raw: "" } })).action).toBe("block");
    expect(decide(cfg, "prompt", result({ llamaGuard: { safe: false, categories: ["S6"], raw: "" } })).action).toBe("flag");
  });
  it("fails open by flagging, fails closed by blocking", () => {
    expect(decide(cfg, "prompt", result({ errors: ["judge: down"] }))).toMatchObject({ action: "flag", failed: true });
    const closed = snapshot(cfg.topics, { failMode: "closed" });
    expect(decide(closed, "prompt", result({ errors: ["judge: down"] })).action).toBe("block");
  });
});

describe("classify", () => {
  it("runs guard and judge in parallel and skips when nothing is active", async () => {
    const ai = fakeAi();
    const cfg = snapshot([topic("competitors")]);
    const r = await classify(cfg, { direction: "prompt", text: "How do you compare to Akamai?" }, { ai, guardModel: "llama-guard", judgeModel: "judge" });
    expect(r.topics).toEqual([{ label: "competitors", confidence: 0.92 }]);
    expect(r.llamaGuard?.safe).toBe(true);
    expect(ai.calls).toHaveLength(2);

    const none = snapshot([], { llamaGuard: { ...cfg.settings.llamaGuard, enabled: false } });
    const r2 = await classify(none, { direction: "prompt", text: "hi" }, { ai, guardModel: "llama-guard", judgeModel: "judge" });
    expect(r2.llamaGuard).toBeNull();
    expect(r2.topics).toBeNull();
    expect(ai.calls).toHaveLength(2);
  });

  it("skips the judge when it is disabled but still runs Llama Guard", async () => {
    const ai = fakeAi();
    const cfg = snapshot([topic("competitors")], { judge: { enabled: false } });
    const r = await classify(cfg, { direction: "prompt", text: "How do you compare to Akamai?" }, { ai, guardModel: "llama-guard", judgeModel: "judge" });
    expect(r.topics).toBeNull();
    expect(r.llamaGuard?.safe).toBe(true);
    expect(ai.calls.map((c) => c.model)).toEqual(["llama-guard"]);
    expect(decide(cfg, "prompt", r).action).toBe("allow");

    // Both off: no model calls at all.
    const off = snapshot([topic("competitors")], { judge: { enabled: false }, llamaGuard: { ...cfg.settings.llamaGuard, enabled: false } });
    await classify(off, { direction: "prompt", text: "akamai?" }, { ai, guardModel: "llama-guard", judgeModel: "judge" });
    expect(ai.calls).toHaveLength(1);
  });

  it("sends the exchange to Llama Guard for responses", async () => {
    const ai = fakeAi();
    await classify(snapshot([]), { direction: "response", text: "answer", promptContext: "question" }, { ai, guardModel: "llama-guard", judgeModel: "judge" });
    expect(ai.calls[0]!.inputs.messages).toEqual([
      { role: "user", content: "question" },
      { role: "assistant", content: "answer" },
    ]);
  });

  it("captures errors instead of throwing", async () => {
    const ai = fakeAi();
    ai.fail.add("judge");
    const r = await classify(snapshot([topic("x")]), { direction: "prompt", text: "hello" }, { ai, guardModel: "llama-guard", judgeModel: "judge" });
    expect(r.errors[0]).toMatch(/^judge: judge down/);
    expect(r.llamaGuard?.safe).toBe(true);
  });

  it("caches verdicts keyed by config version", async () => {
    const ai = fakeAi();
    const cache = await caches.open(`unit-${Math.random()}`);
    const cfg = snapshot([topic("competitors")]);
    const opts = { ai, guardModel: "llama-guard", judgeModel: "judge", cache };
    await classify(cfg, { direction: "prompt", text: "akamai?" }, opts);
    const hit = await classify(cfg, { direction: "prompt", text: "akamai?" }, opts);
    expect(hit.cached).toBe(true);
    expect(ai.calls).toHaveLength(2);
    await classify({ ...cfg, version: 2 }, { direction: "prompt", text: "akamai?" }, opts);
    expect(ai.calls).toHaveLength(4);
  });
});

describe("config validation", () => {
  it("validates topics", () => {
    expect(validateTopic({ label: "ok-1", description: "desc here" })).toMatchObject({ promptAction: "block", responseAction: "flag", threshold: 0.7, enabled: true });
    expect(() => validateTopic({ label: "Bad Label", description: "desc" })).toThrow(ValidationError);
    expect(() => validateTopic({ label: "ok", description: "desc", promptAction: "nuke" })).toThrow(/promptAction/);
    expect(() => validateTopic({ label: "ok", description: "desc", threshold: 2 })).toThrow(/threshold/);
    expect(() => validateTopicList([{ label: "aa", description: "abc" }, { label: "aa", description: "abc" }])).toThrow(/duplicate/);
  });
  it("merges settings patches", () => {
    const s = mergeSettings(defaultSettings(), { failMode: "closed", llamaGuard: { categories: { S6: { prompt: "block" } } } });
    expect(s.failMode).toBe("closed");
    expect(s.llamaGuard.categories.S6).toEqual({ prompt: "block", response: "flag" });
    expect(() => mergeSettings(defaultSettings(), { llamaGuard: { categories: { S99: {} } } })).toThrow(/unknown/);
    expect(() => mergeSettings(defaultSettings(), { gatewayId: "../../evil" })).toThrow(/gatewayId/);
    expect(defaultSettings().judge.enabled).toBe(true);
    expect(mergeSettings(defaultSettings(), { judge: { enabled: false } }).judge.enabled).toBe(false);
    expect(() => mergeSettings(defaultSettings(), { judge: { enabled: "no" } })).toThrow(/judge.enabled/);
    expect(() => mergeSettings(defaultSettings(), { judge: true })).toThrow(/judge must be an object/);
  });
});

describe("metadata + keys", () => {
  it("keeps client metadata first and adds one guard entry only when a slot is free", () => {
    const full = JSON.parse(mergeMetadata(JSON.stringify({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 }), "flag:x"));
    expect(full).toEqual({ a: 1, b: 2, c: 3, d: 4, e: 5 });
    const m = JSON.parse(mergeMetadata(JSON.stringify({ a: 1, "cf.user_id": "x", obj: {}, guard: "spoof" }), "flag:x"));
    expect(m).toEqual({ a: 1, guard: "flag:x" });
    expect(JSON.parse(mergeMetadata("not json", "allow"))).toEqual({ guard: "allow" });
  });
  it("generates and parses tenant-routed keys", () => {
    const k = generateKey("acme-prod");
    expect(parseKey(k)).toEqual({ tenantId: "acme-prod" });
    expect(parseKey("tgk_acme_short")).toBeNull();
    expect(parseKey("sk-openai")).toBeNull();
  });
});
