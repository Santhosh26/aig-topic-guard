import { classify, type AiRunner } from "./classifier";
import { extractPrompt, extractResponse } from "./extract";
import { decide, reasonSummary } from "./policy";
import type { Decision, Direction, GuardEvent, TenantConfigSnapshot } from "./types";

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
  /** Persist guard events (fire-and-forget). */
  log: (events: GuardEvent[]) => void;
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

function snippet(cfg: TenantConfigSnapshot, text: string): string {
  return cfg.settings.logSnippets ? text.slice(0, 280) : "";
}

export async function guardAndForward(
  req: Request,
  upstreamPath: string,
  cfg: TenantConfigSnapshot,
  keyVia: "x-guard-key" | "authorization" | "x-api-key",
  deps: ProxyDeps,
): Promise<Response> {
  const requestId = crypto.randomUUID();
  const url = new URL(req.url);
  const gatewayId = cfg.settings.gatewayId || deps.defaultGatewayId;
  const upstream = `${deps.upstreamBase.replace(/\/$/, "")}/${deps.accountId}/${gatewayId}/${upstreamPath}${url.search}`;

  const fwdHeaders = new Headers(req.headers);
  for (const h of STRIP_HEADERS) fwdHeaders.delete(h);
  if (keyVia === "authorization") fwdHeaders.delete("authorization");
  if (keyVia === "x-api-key") fwdHeaders.delete("x-api-key");
  if (cfg.settings.gatewayToken && !fwdHeaders.has("cf-aig-authorization"))
    fwdHeaders.set("cf-aig-authorization", `Bearer ${cfg.settings.gatewayToken}`);

  const outHeaders = new Headers({ "x-guard-request-id": requestId });
  const passthrough = async (reason: string) => {
    fwdHeaders.set("cf-aig-metadata", mergeMetadata(fwdHeaders.get("cf-aig-metadata"), reason));
    const res = await deps.fetch(upstream, { method: req.method, headers: fwdHeaders, body: req.body, redirect: "manual" });
    const r = new Response(res.body, res);
    outHeaders.forEach((v, k) => r.headers.set(k, v));
    r.headers.set("x-guard-action", reason);
    return r;
  };

  const ct = req.headers.get("content-type") ?? "";
  if (req.method !== "POST" || !ct.includes("json")) return passthrough("skipped");

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return jsonError(413, "body_too_large", "Request body exceeds 10 MB", {}, outHeaders);
  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) return jsonError(413, "body_too_large", "Request body exceeds 10 MB", {}, outHeaders);

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    if (cfg.settings.failMode === "closed") return jsonError(400, "invalid_json", "Request body is not valid JSON", {}, outHeaders);
    return forwardRaw("unparsed");
  }

  const prompt = extractPrompt(body);
  const promptText = cfg.settings.inspectScope === "all_user" ? prompt.allUser.join("\n\n") : prompt.lastUser;
  const events: GuardEvent[] = [];
  const record = (direction: Direction, d: Decision, r: Awaited<ReturnType<typeof classify>>, text: string) => {
    if (d.action === "allow" && !cfg.settings.logAllowed) return;
    events.push({
      ts: Date.now(),
      requestId,
      direction,
      action: d.action,
      reasons: d.reasons,
      errors: r.errors,
      latencyMs: r.latencyMs,
      cached: r.cached,
      path: upstreamPath.slice(0, 200),
      model: prompt.model.slice(0, 100),
      snippet: snippet(cfg, text),
    });
  };
  const flush = () => events.length && deps.log(events);
  const classifierOpts = {
    ai: deps.ai,
    guardModel: deps.guardModel,
    judgeModel: deps.judgeModel,
    classifierGatewayId: deps.classifierGatewayId,
    cache: deps.cache,
  };

  // ---- prompt check ----
  const pr = await classify(cfg, { direction: "prompt", text: promptText }, classifierOpts);
  const pd = decide(cfg, "prompt", pr);
  record("prompt", pd, pr, promptText);
  outHeaders.set("x-guard-action", pd.action);
  if (pd.reasons.length) outHeaders.set("x-guard-reasons", reasonSummary(pd));
  outHeaders.set("x-guard-latency-ms", String(pr.latencyMs));

  if (pd.action === "block") {
    flush();
    return jsonError(
      403,
      pd.failed && !pd.reasons.some((r) => r.action === "block") ? "guard_unavailable" : "prompt_blocked",
      cfg.settings.blockMessage,
      { request_id: requestId, reasons: pd.reasons.map((r) => ({ source: r.source, id: r.id })) },
      outHeaders,
    );
  }

  // ---- forward ----
  const verdictTag = pd.reasons.length ? `${pd.action}:${reasonSummary(pd, 100)}` : pd.action;
  fwdHeaders.set("cf-aig-metadata", mergeMetadata(fwdHeaders.get("cf-aig-metadata"), verdictTag));
  const res = await deps.fetch(upstream, { method: "POST", headers: fwdHeaders, body: raw, redirect: "manual" });

  const resCt = res.headers.get("content-type") ?? "";
  const streaming = prompt.stream || resCt.includes("text/event-stream");
  const wantResponseCheck = cfg.settings.checkResponses && res.ok && !streaming && resCt.includes("json");

  if (!wantResponseCheck) {
    flush();
    const r = new Response(res.body, res);
    outHeaders.forEach((v, k) => r.headers.set(k, v));
    r.headers.set(
      "x-guard-response-check",
      !cfg.settings.checkResponses ? "disabled" : streaming ? "skipped-streaming" : !res.ok ? "skipped-error" : "skipped-non-json",
    );
    return r;
  }

  // ---- response check (non-streaming) ----
  const resText = await res.text();
  let answer = "";
  try {
    answer = extractResponse(JSON.parse(resText));
  } catch {
    /* treat as no text */
  }
  const rr = await classify(cfg, { direction: "response", text: answer, promptContext: prompt.lastUser }, classifierOpts);
  const rd = decide(cfg, "response", rr);
  record("response", rd, rr, answer);
  flush();
  outHeaders.set("x-guard-response-check", "done");
  outHeaders.set("x-guard-response-action", rd.action);
  if (rd.reasons.length) outHeaders.set("x-guard-response-reasons", reasonSummary(rd));

  if (rd.action === "block") {
    return jsonError(
      403,
      rd.failed && !rd.reasons.some((r) => r.action === "block") ? "guard_unavailable" : "response_blocked",
      cfg.settings.blockMessage,
      { request_id: requestId, reasons: rd.reasons.map((r) => ({ source: r.source, id: r.id })) },
      outHeaders,
    );
  }
  const r = new Response(resText, res);
  r.headers.delete("content-length");
  outHeaders.forEach((v, k) => r.headers.set(k, v));
  return r;

  async function forwardRaw(reason: string): Promise<Response> {
    fwdHeaders.set("cf-aig-metadata", mergeMetadata(fwdHeaders.get("cf-aig-metadata"), reason));
    const res = await deps.fetch(upstream, { method: "POST", headers: fwdHeaders, body: raw, redirect: "manual" });
    const r = new Response(res.body, res);
    outHeaders.forEach((v, k) => r.headers.set(k, v));
    r.headers.set("x-guard-action", reason);
    return r;
  }
}
