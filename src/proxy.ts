import type { AiRunner, ClassifierOptions } from "./classifier";
import { extractPrompt, extractResponse, mapText, selectPromptText } from "./extract";
import { checkText, type CheckOutcome } from "./guard";
import { applyOverrides, parseMetadata } from "./overrides";
import { reasonSummary } from "./policy";
import { evaluateRules, redactText } from "./rules";
import { defaultBlockEvent, guardStream } from "./stream";
import type { Decision, Direction, GuardEvent, KeyIdentity, Reason, TenantConfigSnapshot, UsageReport } from "./types";

export interface ProxyDeps {
  ai: AiRunner;
  fetch: typeof fetch;
  cache?: Cache;
  guardModel: string;
  judgeModel: string;
  classifierGatewayId?: string;
  upstreamBase: string;
  accountId: string;
  defaultGatewayId: string;
  /** Persist guard events and usage (fire-and-forget). */
  record: (events: GuardEvent[], usage: UsageReport) => void;
  waitUntil?: (p: Promise<unknown>) => void;
  analytics?: AnalyticsEngineDataset;
}

export interface ProxyAuth {
  cfg: TenantConfigSnapshot;
  key?: KeyIdentity;
  budgetExceeded?: boolean;
}

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const METADATA_LIMIT = 5; // AI Gateway keeps at most five metadata entries
// Hop-by-hop / guard-only headers never forwarded upstream.
const STRIP_HEADERS = ["host", "x-guard-key", "content-length", "cf-connecting-ip", "x-forwarded-for", "x-real-ip"];

function jsonError(status: number, code: string, message: string, extra: Record<string, unknown> = {}, headers?: Headers): Response {
  const h = headers ?? new Headers();
  h.set("content-type", "application/json");
  return new Response(JSON.stringify({ error: { message, type: "guardrail_violation", code, ...extra } }), { status, headers: h });
}

/**
 * Merge the guard verdict into cf-aig-metadata so it is searchable in AI Gateway logs.
 * Client metadata always wins (apps often use all five slots for routing and billing); the single
 * `guard` entry, e.g. "flag:competitors,S6", is added only when a slot is free. The verdict is
 * still returned in x-guard-* response headers and recorded in the guard's own event log.
 */
export function mergeMetadata(existing: string | null, guard: string): string {
  let client: Record<string, unknown> = {};
  if (existing) {
    try {
      const parsed = JSON.parse(existing);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) client = parsed;
    } catch {
      /* invalid client metadata is dropped */
    }
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(client)) {
    if (Object.keys(out).length >= METADATA_LIMIT) break;
    if (k.startsWith("cf.") || k === "guard") continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  if (Object.keys(out).length < METADATA_LIMIT) out.guard = guard.slice(0, 120);
  return JSON.stringify(out);
}

const errorCode = (d: Decision, kind: "prompt_blocked" | "response_blocked") =>
  d.failed && !d.reasons.some((r) => r.action === "block") ? "guard_unavailable" : kind;

const verdictTag = (d: Decision) => {
  const base = d.wouldBlock ? "monitor" : d.action;
  return d.reasons.length ? `${base}:${reasonSummary(d, 100)}` : base;
};

export async function guardAndForward(
  req: Request,
  upstreamPath: string,
  auth: ProxyAuth,
  keyVia: "x-guard-key" | "authorization" | "x-api-key",
  deps: ProxyDeps,
): Promise<Response> {
  const requestId = crypto.randomUUID();
  const url = new URL(req.url);
  const base = auth.cfg;
  const gatewayId = base.settings.gatewayId || deps.defaultGatewayId;
  const upstream = `${deps.upstreamBase.replace(/\/$/, "")}/${deps.accountId}/${gatewayId}/${upstreamPath}${url.search}`;

  const fwdHeaders = new Headers(req.headers);
  for (const h of STRIP_HEADERS) fwdHeaders.delete(h);
  if (keyVia === "authorization") fwdHeaders.delete("authorization");
  if (keyVia === "x-api-key") fwdHeaders.delete("x-api-key");
  if (base.settings.gatewayToken && !fwdHeaders.has("cf-aig-authorization"))
    fwdHeaders.set("cf-aig-authorization", `Bearer ${base.settings.gatewayToken}`);

  const outHeaders = new Headers({ "x-guard-request-id": requestId });
  const usage: UsageReport = { checks: [], calls: 0, keyId: auth.key?.id };
  const events: GuardEvent[] = [];
  let flushed = false;
  const flush = () => {
    if (flushed) return;
    flushed = true;
    deps.record(events, usage);
  };

  const finish = (res: Response, extra: Record<string, string> = {}) => {
    const r = new Response(res.body, res);
    outHeaders.forEach((v, k) => r.headers.set(k, v));
    for (const [k, v] of Object.entries(extra)) r.headers.set(k, v);
    return r;
  };
  const passthrough = async (reason: string, body: BodyInit | null) => {
    fwdHeaders.set("cf-aig-metadata", mergeMetadata(fwdHeaders.get("cf-aig-metadata"), reason));
    const res = await deps.fetch(upstream, { method: req.method, headers: fwdHeaders, body, redirect: "manual" });
    flush();
    return finish(res, { "x-guard-action": reason });
  };

  const ct = req.headers.get("content-type") ?? "";
  if (req.method !== "POST" || !ct.includes("json")) return passthrough("skipped", req.body);

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return jsonError(413, "body_too_large", "Request body exceeds 10 MB", {}, outHeaders);
  let raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) return jsonError(413, "body_too_large", "Request body exceeds 10 MB", {}, outHeaders);

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    if (base.settings.failMode === "closed") return jsonError(400, "invalid_json", "Request body is not valid JSON", {}, outHeaders);
    return passthrough("unparsed", raw);
  }

  // Effective policy for this request (per-route / model / key / metadata overrides).
  const firstPass = extractPrompt(body);
  const cfg = applyOverrides(base, {
    path: upstreamPath,
    model: firstPass.model,
    keyName: auth.key?.name,
    metadata: parseMetadata(req.headers.get("cf-aig-metadata")),
  });
  if (cfg.applied?.length) outHeaders.set("x-guard-overrides", cfg.applied.join(","));

  const opts: ClassifierOptions = {
    ai: deps.ai,
    guardModel: deps.guardModel,
    judgeModel: deps.judgeModel,
    classifierGatewayId: deps.classifierGatewayId,
    cache: deps.cache,
    skipReason: auth.budgetExceeded ? "budget_exceeded: daily classifier call limit reached" : undefined,
  };

  // ---- redaction (prompt): applied to every text field in the body, before classification ----
  const redactRules = (cfg.rules ?? []).filter((r) => r.enabled && r.action === "redact" && r.direction !== "response");
  const redactReasons: Reason[] = [];
  if (redactRules.length) {
    const allText = [...firstPass.allUser, ...firstPass.system, ...firstPass.tool].join("\n");
    const hits = evaluateRules(redactRules, "prompt", allText).redactions;
    if (hits.length) {
      body = mapText(body, (s) => redactText(hits, s));
      raw = JSON.stringify(body);
      for (const r of hits) redactReasons.push({ source: "rule", id: r.id, name: r.description || r.pattern.slice(0, 80), action: "redact" });
      outHeaders.set("x-guard-redacted", hits.map((r) => r.id).join(","));
    }
  }
  const prompt = redactReasons.length ? extractPrompt(body) : firstPass;
  const promptText = selectPromptText(prompt, cfg.settings);

  const record = (direction: Direction, out: CheckOutcome, text: string, stream = false) => {
    const d = out.decision;
    usage.calls += out.result.calls;
    usage.checks.push({
      direction,
      action: d.action,
      latencyMs: out.result.latencyMs,
      failed: d.failed,
      wouldBlock: d.wouldBlock,
      reasons: d.reasons.map((r) => r.id),
    });
    deps.analytics?.writeDataPoint({
      indexes: [cfg.tenantId],
      blobs: [cfg.tenantId, direction, d.action, reasonSummary(d, 200), prompt.model.slice(0, 100), d.wouldBlock ? "monitor" : "", auth.key?.name ?? ""],
      doubles: [out.result.latencyMs, d.failed ? 1 : 0, out.result.calls, out.result.cached ? 1 : 0],
    });
    if (d.action === "allow" && !cfg.settings.logAllowed) return;
    events.push({
      ts: Date.now(),
      requestId,
      direction,
      action: d.action,
      reasons: d.reasons,
      errors: out.result.errors,
      latencyMs: out.result.latencyMs,
      cached: out.result.cached,
      path: upstreamPath.slice(0, 200),
      model: prompt.model.slice(0, 100),
      snippet: cfg.settings.logSnippets ? text.slice(0, 280) : "",
      wouldBlock: d.wouldBlock || undefined,
      keyName: auth.key?.name,
      overrides: cfg.applied?.length ? cfg.applied : undefined,
      stream: stream || undefined,
    });
  };

  // ---- prompt check ----
  const po = await checkText(cfg, "prompt", promptText, undefined, opts);
  if (redactReasons.length) {
    po.decision.reasons.unshift(...redactReasons);
    if (po.decision.action === "allow") po.decision.action = "flag";
  }
  const pd = po.decision;
  record("prompt", po, promptText);
  outHeaders.set("x-guard-action", pd.action);
  if (pd.wouldBlock) outHeaders.set("x-guard-would-block", "true");
  if (pd.reasons.length) outHeaders.set("x-guard-reasons", reasonSummary(pd));
  outHeaders.set("x-guard-latency-ms", String(po.result.latencyMs));

  if (pd.action === "block") {
    flush();
    return jsonError(
      403,
      errorCode(pd, "prompt_blocked"),
      cfg.settings.blockMessage,
      { request_id: requestId, reasons: pd.reasons.filter((r) => r.action === "block").map((r) => ({ source: r.source, id: r.id })) },
      outHeaders,
    );
  }

  // ---- forward ----
  fwdHeaders.set("cf-aig-metadata", mergeMetadata(fwdHeaders.get("cf-aig-metadata"), verdictTag(pd)));
  const res = await deps.fetch(upstream, { method: "POST", headers: fwdHeaders, body: raw, redirect: "manual" });

  const resCt = res.headers.get("content-type") ?? "";
  const isSse = resCt.includes("text/event-stream");
  const streaming = prompt.stream || isSse;
  const promptContext = prompt.lastUser;

  // ---- streaming response check ----
  if (streaming && isSse && res.ok && res.body && cfg.settings.checkResponses && cfg.settings.stream.enabled) {
    let lastStream: { out: CheckOutcome; text: string } | null = null;
    const guarded = guardStream(res.body, {
      mode: cfg.settings.stream.mode,
      windowChars: cfg.settings.stream.windowChars,
      check: async (text) => {
        const out = await checkText(cfg, "response", text, promptContext, opts);
        lastStream = { out, text };
        return out.decision;
      },
      onDone: ({ blocked, decision }) => {
        if (lastStream) {
          if (blocked && decision) lastStream.out.decision = decision;
          record("response", lastStream.out, lastStream.text, true);
        }
        flush();
      },
      blockEvent: (d, format) => defaultBlockEvent(cfg.settings.blockMessage, requestId, d, format),
      // The pump is driven by the client reading the body; it must not be tied to waitUntil.
    });
    const r = new Response(guarded, res);
    r.headers.delete("content-length");
    outHeaders.forEach((v, k) => r.headers.set(k, v));
    r.headers.set("x-guard-response-check", `streaming-${cfg.settings.stream.mode}`);
    return r;
  }

  const wantResponseCheck = cfg.settings.checkResponses && res.ok && !streaming && resCt.includes("json");
  if (!wantResponseCheck) {
    flush();
    return finish(res, {
      "x-guard-response-check": !cfg.settings.checkResponses
        ? "disabled"
        : streaming
          ? isSse
            ? !cfg.settings.stream.enabled
              ? "skipped-streaming"
              : "skipped-error"
            : "skipped-non-sse-stream"
          : !res.ok
            ? "skipped-error"
            : "skipped-non-json",
    });
  }

  // ---- response check (non-streaming) ----
  let resText = await res.text();
  let parsed: unknown = null;
  let answer = "";
  try {
    parsed = JSON.parse(resText);
    answer = extractResponse(parsed);
  } catch {
    /* treat as no text */
  }
  const ro = await checkText(cfg, "response", answer, promptContext, opts);
  const rd = ro.decision;
  record("response", ro, answer);
  flush();
  outHeaders.set("x-guard-response-check", "done");
  outHeaders.set("x-guard-response-action", rd.action);
  if (rd.wouldBlock) outHeaders.set("x-guard-response-would-block", "true");
  if (rd.reasons.length) outHeaders.set("x-guard-response-reasons", reasonSummary(rd));

  if (rd.action === "block") {
    return jsonError(
      403,
      errorCode(rd, "response_blocked"),
      cfg.settings.blockMessage,
      { request_id: requestId, reasons: rd.reasons.filter((r) => r.action === "block").map((r) => ({ source: r.source, id: r.id })) },
      outHeaders,
    );
  }
  if (ro.rules.redactions.length && parsed !== null) {
    resText = JSON.stringify(mapText(parsed, (s) => redactText(ro.rules.redactions, s)));
    outHeaders.set("x-guard-response-redacted", ro.rules.redactions.map((r) => r.id).join(","));
  }
  const r = new Response(resText, res);
  r.headers.delete("content-length");
  outHeaders.forEach((v, k) => r.headers.set(k, v));
  return r;
}
