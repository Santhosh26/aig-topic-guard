/**
 * Guard a streamed (SSE) model response. Text deltas are accumulated across provider formats
 * and classified every `windowChars` characters and once more at the end of the stream.
 *
 * - buffered: events are held until the window containing them passes (nothing unchecked
 *   reaches the client; adds one classification latency per window).
 * - async: events are forwarded immediately; a block verdict cuts the stream with an error
 *   event. Terminal events ([DONE], message_stop, response.completed) are always held until
 *   the final verdict, so a client never sees a "normal" end to a blocked answer.
 */
import type { Decision } from "./types";

export type StreamFormat = "openai" | "responses" | "anthropic" | "gemini" | "workers-ai";

export interface StreamGuardOptions {
  mode: "buffered" | "async";
  windowChars: number;
  /** Classify the full text so far and decide. */
  check: (text: string) => Promise<Decision>;
  /** Called once when the stream ends (normally, blocked, or errored). */
  onDone: (r: { text: string; decision: Decision | null; blocked: boolean; checks: number; format: StreamFormat }) => void;
  /** Build the error event emitted when the stream is blocked. */
  blockEvent: (d: Decision, format: StreamFormat) => string;
  waitUntil?: (p: Promise<unknown>) => void;
}

interface ParsedEvent {
  raw: string;
  delta: string;
  terminal: boolean;
  format?: StreamFormat;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function partsText(parts: unknown): string {
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  return parts.map((p) => (typeof p === "string" ? p : isObj(p) && typeof p.text === "string" ? p.text : "")).join("");
}

/** Extract the text delta from one SSE event, across provider formats. */
export function parseSseEvent(raw: string): ParsedEvent {
  let eventName = "";
  const data: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith("event:")) eventName = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  const payload = data.join("\n");
  const ev: ParsedEvent = { raw, delta: "", terminal: false };
  if (!payload) return ev;
  if (payload.trim() === "[DONE]") return { ...ev, terminal: true };
  let j: unknown;
  try {
    j = JSON.parse(payload);
  } catch {
    return ev;
  }
  if (!isObj(j)) return ev;
  const type = typeof j.type === "string" ? j.type : eventName;
  // Anthropic Messages
  if (type.startsWith("message_") || type.startsWith("content_block") || type === "ping") {
    ev.format = "anthropic";
    if (type === "content_block_delta" && isObj(j.delta) && typeof j.delta.text === "string") ev.delta = j.delta.text;
    if (type === "message_stop") ev.terminal = true;
    return ev;
  }
  // OpenAI Responses API
  if (type.startsWith("response.")) {
    ev.format = "responses";
    if (type === "response.output_text.delta" && typeof j.delta === "string") ev.delta = j.delta;
    if (type === "response.completed" || type === "response.incomplete") ev.terminal = true;
    return ev;
  }
  // OpenAI Chat Completions (and compat)
  if (Array.isArray(j.choices)) {
    ev.format = "openai";
    ev.delta = j.choices
      .map((c) => (isObj(c) ? (isObj(c.delta) ? partsText(c.delta.content) : typeof c.text === "string" ? c.text : "") : ""))
      .join("");
    return ev;
  }
  // Gemini
  if (Array.isArray(j.candidates)) {
    ev.format = "gemini";
    ev.delta = j.candidates.map((c) => (isObj(c) && isObj(c.content) ? partsText(c.content.parts) : "")).join("");
    return ev;
  }
  // Workers AI
  if (typeof j.response === "string") {
    ev.format = "workers-ai";
    ev.delta = j.response;
  }
  return ev;
}

export function guardStream(body: ReadableStream<Uint8Array>, opts: StreamGuardOptions): ReadableStream<Uint8Array> {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const pump = (async () => {
    const reader = body.getReader();
    let buf = "";
    let text = "";
    let checkedLen = 0;
    let checks = 0;
    let format: StreamFormat = "openai";
    let held: string[] = [];
    let pending: Promise<void> | null = null;
    let blockedBy: Decision | null = null;
    let last: Decision | null = null;
    let failed = false;

    const write = (s: string) => writer.write(enc.encode(s));
    const flushHeld = async () => {
      for (const e of held) await write(e);
      held = [];
    };
    let verifiedLen = 0;
    const runCheck = async (snapshot: string) => {
      checks++;
      const d = await opts.check(snapshot);
      verifiedLen = Math.max(verifiedLen, snapshot.length);
      last = d;
      if (d.action === "block") blockedBy ??= d;
    };
    const handle = async (raw: string): Promise<boolean> => {
      const ev = parseSseEvent(raw);
      if (ev.format) format = ev.format;
      text += ev.delta;
      const out = `${raw}\n\n`;
      if (opts.mode === "buffered" || ev.terminal) held.push(out);
      else await write(out);
      if (text.length - checkedLen >= opts.windowChars) {
        checkedLen = text.length;
        if (opts.mode === "buffered") {
          await runCheck(text);
          if (blockedBy) return false;
          await flushHeld();
        } else if (!pending) {
          const snap = text;
          pending = runCheck(snap).finally(() => (pending = null));
        }
      }
      return !blockedBy;
    };

    try {
      outer: while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        // Normalise CRLF, but keep a trailing \r until we know whether \n follows.
        const keepCr = buf.endsWith("\r");
        buf = (keepCr ? buf.slice(0, -1) : buf).replace(/\r\n?/g, "\n") + (keepCr ? "\r" : "");
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!raw.trim()) continue;
          if (!(await handle(raw))) break outer;
        }
        if (blockedBy) break;
      }
      if (!blockedBy && buf.trim()) await handle(buf.replace(/\r/g, "").trimEnd());
      if (pending) await pending;
      if (!blockedBy && text.length > 0 && verifiedLen < text.length) await runCheck(text);
      if (blockedBy) {
        held = [];
        await reader.cancel().catch(() => {});
        await write(opts.blockEvent(blockedBy, format));
      } else await flushHeld();
    } catch (e) {
      failed = true;
      console.error("stream_guard_error", e instanceof Error ? e.message : String(e));
      await reader.cancel().catch(() => {});
    } finally {
      try {
        opts.onDone({ text, decision: blockedBy ?? last, blocked: !!blockedBy, checks, format });
      } catch {
        /* never let logging break the stream */
      }
      if (failed) await writer.abort().catch(() => {});
      else await writer.close().catch(() => {});
    }
  })();
  opts.waitUntil?.(pump);
  return readable;
}

/** SSE error event in the shape each provider's SDK understands. */
export function defaultBlockEvent(message: string, requestId: string, d: Decision, format: StreamFormat): string {
  const reasons = d.reasons.map((r) => ({ source: r.source, id: r.id }));
  const code = d.failed && !d.reasons.some((r) => r.action === "block") ? "guard_unavailable" : "response_blocked";
  if (format === "anthropic")
    return `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "guardrail_violation", code, message, request_id: requestId, reasons } })}\n\n`;
  if (format === "responses")
    return `event: error\ndata: ${JSON.stringify({ type: "error", code, message, request_id: requestId, reasons })}\n\n`;
  return `data: ${JSON.stringify({ error: { message, type: "guardrail_violation", code, request_id: requestId, reasons } })}\n\n`;
}
