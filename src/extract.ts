/**
 * Extract human-readable text from LLM request and response bodies across the
 * provider formats AI Gateway supports. Everything is best-effort and defensive:
 * unknown shapes yield empty results rather than throwing.
 */
import type { Settings } from "./types";

export interface PromptText {
  /** Text of the most recent user turn. */
  lastUser: string;
  /** Every user turn, oldest first. */
  allUser: string[];
  /** System / developer instructions. */
  system: string[];
  /** Tool / function results fed back to the model (agent and RAG content). */
  tool: string[];
  /** Model name if the body names one. */
  model: string;
  /** True when the client asked for a streamed response. */
  stream: boolean;
}

type Json = unknown;

const isObj = (v: Json): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: Json): string => (typeof v === "string" ? v : "");
const stringify = (v: Json): string => (typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v));

/** Flatten a message `content` field (string, content-part array, or Gemini parts). Tool results go to `tools` when given. */
export function contentToText(content: Json, tools?: string[]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (!isObj(part)) return "";
        // Anthropic tool_result blocks can nest content
        if (part.type === "tool_result") {
          const t = contentToText(part.content);
          if (tools) {
            if (t) tools.push(t);
            return "";
          }
          return t;
        }
        // Gemini functionResponse parts
        if (isObj(part.functionResponse)) {
          if (tools) tools.push(stringify(part.functionResponse.response));
          return "";
        }
        // OpenAI chat {type:"text",text}, Responses {type:"input_text"|"output_text",text},
        // Anthropic {type:"text",text}, Gemini {text}
        if (typeof part.text === "string") return part.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (isObj(content) && typeof content.text === "string") return content.text;
  return "";
}

function fromMessages(messages: Json[], out: PromptText): void {
  for (const m of messages) {
    if (!isObj(m)) continue;
    const role = str(m.role);
    // OpenAI Responses function results
    if (m.type === "function_call_output") {
      const t = stringify(m.output);
      if (t) out.tool.push(t);
      continue;
    }
    if (role === "tool" || role === "function") {
      const t = contentToText(m.content) || stringify(m.content);
      if (t) out.tool.push(t);
      continue;
    }
    // Gemini uses `parts`, everyone else `content`
    const text = contentToText(m.content ?? m.parts, out.tool);
    if (!text) continue;
    if (role === "user") out.allUser.push(text);
    else if (role === "system" || role === "developer") out.system.push(text);
  }
}

export function extractPrompt(body: Json): PromptText {
  const out: PromptText = { lastUser: "", allUser: [], system: [], tool: [], model: "", stream: false };

  // AI Gateway Universal Endpoint: an array of provider steps; inspect each step's query.
  if (Array.isArray(body)) {
    for (const step of body) {
      if (!isObj(step)) continue;
      const inner = extractPrompt(step.query);
      out.allUser.push(...inner.allUser);
      out.system.push(...inner.system);
      out.tool.push(...inner.tool);
      out.model ||= inner.model;
      out.stream ||= inner.stream;
    }
    // Fallback steps usually repeat the same conversation; dedupe.
    out.allUser = [...new Set(out.allUser)];
    out.system = [...new Set(out.system)];
    out.tool = [...new Set(out.tool)];
    out.lastUser = out.allUser.at(-1) ?? "";
    return out;
  }
  if (!isObj(body)) return out;

  out.model = str(body.model);
  out.stream = body.stream === true;

  // Anthropic top-level system (string or blocks), OpenAI Responses `instructions`
  const sys = contentToText(body.system) || str(body.instructions);
  if (sys) out.system.push(sys);

  if (Array.isArray(body.messages)) fromMessages(body.messages, out);
  // Gemini
  if (Array.isArray(body.contents)) fromMessages(body.contents, out);
  if (isObj(body.systemInstruction)) {
    const t = contentToText(body.systemInstruction.parts);
    if (t) out.system.push(t);
  }
  // OpenAI Responses API: `input` is a string or an array of items
  if (typeof body.input === "string") out.allUser.push(body.input);
  else if (Array.isArray(body.input)) {
    fromMessages(
      body.input.map((i) => (isObj(i) && !i.role && i.type === "message" ? { ...i, role: "user" } : i)),
      out,
    );
  }
  // Workers AI / legacy completions
  if (typeof body.prompt === "string") out.allUser.push(body.prompt);

  out.lastUser = out.allUser.at(-1) ?? "";
  return out;
}

/** The text to classify for a prompt, according to the tenant's inspection settings. */
export function selectPromptText(p: PromptText, s: Pick<Settings, "inspectScope" | "inspectTurns" | "inspectSystem" | "inspectTools">): string {
  const user =
    s.inspectScope === "all_user" ? p.allUser : s.inspectScope === "recent_user" ? p.allUser.slice(-s.inspectTurns) : p.lastUser ? [p.lastUser] : [];
  const parts: string[] = [];
  if (s.inspectSystem && p.system.length) parts.push(...p.system.map((t) => `[system]\n${t}`));
  if (s.inspectTools && p.tool.length) parts.push(...p.tool.map((t) => `[tool result]\n${t}`));
  parts.push(...user);
  return parts.join("\n\n");
}

/** Extract the assistant's text from a non-streaming provider response. */
export function extractResponse(body: Json): string {
  if (!isObj(body)) return "";
  const parts: string[] = [];

  // OpenAI chat completions
  if (Array.isArray(body.choices)) {
    for (const c of body.choices) {
      if (!isObj(c)) continue;
      if (isObj(c.message)) parts.push(contentToText(c.message.content));
      else if (typeof c.text === "string") parts.push(c.text);
    }
  }
  // OpenAI Responses API
  if (typeof body.output_text === "string") parts.push(body.output_text);
  else if (Array.isArray(body.output)) {
    for (const o of body.output) if (isObj(o) && o.type === "message") parts.push(contentToText(o.content));
  }
  // Anthropic
  if (body.type === "message" && Array.isArray(body.content)) parts.push(contentToText(body.content));
  // Gemini
  if (Array.isArray(body.candidates)) {
    for (const c of body.candidates) if (isObj(c) && isObj(c.content)) parts.push(contentToText(c.content.parts));
  }
  // Workers AI: { result: { response } } via REST, { response } via gateway/binding
  const wai = isObj(body.result) ? body.result : body;
  if (typeof wai.response === "string") parts.push(wai.response);

  return parts.filter(Boolean).join("\n");
}

/** Keep head and tail when text exceeds the limit (attacks often hide at either end). */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - 5) / 2);
  return `${text.slice(0, half)}\n...\n${text.slice(-half)}`;
}

/**
 * Split text into chunks of at most `size` characters with a small overlap, so a phrase on a
 * boundary is seen whole by at least one chunk. When more than `maxChunks` would be needed,
 * evenly spaced chunks are returned (always including the first and last) and truncated=true.
 */
export function chunkText(text: string, size: number, maxChunks: number): { chunks: string[]; truncated: boolean } {
  if (text.length <= size) return { chunks: [text], truncated: false };
  const overlap = Math.min(200, Math.floor(size / 10));
  const step = size - overlap;
  const starts: number[] = [];
  for (let s = 0; s < text.length; s += step) {
    starts.push(s);
    if (s + size >= text.length) break;
  }
  if (starts.length <= maxChunks) return { chunks: starts.map((s) => text.slice(s, s + size)), truncated: false };
  if (maxChunks === 1) return { chunks: [clip(text, size)], truncated: true };
  const picked = new Set<number>();
  for (let i = 0; i < maxChunks; i++) picked.add(starts[Math.round((i * (starts.length - 1)) / (maxChunks - 1))]!);
  return { chunks: [...picked].sort((a, b) => a - b).map((s) => text.slice(s, s + size)), truncated: true };
}

const TEXT_KEYS = new Set(["content", "text", "prompt", "input", "instructions", "system", "output_text", "response"]);
const NON_TEXT_KEYS = new Set([
  "role", "type", "id", "model", "name", "call_id", "tool_call_id", "tool_use_id", "mime_type", "mimeType", "url",
  "image_url", "source", "inline_data", "inlineData", "file_data", "fileData", "finish_reason", "stop_reason", "index",
]);

/**
 * Apply `fn` to every human-text string in a request or response body (message contents, parts,
 * prompts, outputs). Used for redaction. Never touches model names, ids, roles, URLs or base64 data.
 */
export function mapText(body: Json, fn: (s: string) => string): Json {
  const walk = (v: Json, textCtx: boolean): Json => {
    if (typeof v === "string") return textCtx ? fn(v) : v;
    if (Array.isArray(v)) return v.map((x) => walk(x, textCtx));
    if (isObj(v)) {
      const out: Record<string, Json> = {};
      for (const [k, x] of Object.entries(v)) {
        if (NON_TEXT_KEYS.has(k)) out[k] = x;
        else out[k] = walk(x, TEXT_KEYS.has(k) || (textCtx && (k === "parts" || k === "content" || k === "text")));
      }
      return out;
    }
    return v;
  };
  // Message arrays, choices, candidates etc. are reached through their text-bearing keys.
  const visit = (v: Json): Json => {
    if (Array.isArray(v)) return v.map(visit);
    if (!isObj(v)) return v;
    const out: Record<string, Json> = {};
    for (const [k, x] of Object.entries(v)) {
      if (TEXT_KEYS.has(k) || k === "parts") out[k] = walk(x, true);
      else if (["messages", "contents", "choices", "candidates", "output", "message", "delta", "result", "query", "systemInstruction"].includes(k)) out[k] = visit(x);
      else out[k] = x;
    }
    return out;
  };
  return visit(body);
}
