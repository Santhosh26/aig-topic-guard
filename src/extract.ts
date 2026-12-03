/**
 * Extract human-readable text from LLM request and response bodies across the
 * provider formats AI Gateway supports. Everything is best-effort and defensive:
 * unknown shapes yield empty results rather than throwing.
 */

export interface PromptText {
  /** Text of the most recent user turn. */
  lastUser: string;
  /** Every user turn, oldest first. */
  allUser: string[];
  /** System / developer instructions. */
  system: string[];
  /** Model name if the body names one. */
  model: string;
  /** True when the client asked for a streamed response. */
  stream: boolean;
}

type Json = unknown;

const isObj = (v: Json): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: Json): string => (typeof v === "string" ? v : "");

/** Flatten a message `content` field (string, content-part array, or Gemini parts). */
export function contentToText(content: Json): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (!isObj(part)) return "";
        // OpenAI chat {type:"text",text}, Responses {type:"input_text"|"output_text",text},
        // Anthropic {type:"text",text}, Gemini {text}
        if (typeof part.text === "string") return part.text;
        // Anthropic tool_result blocks can nest content
        if (part.type === "tool_result") return contentToText(part.content);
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
    // Gemini uses `parts`, everyone else `content`
    const text = contentToText(m.content ?? m.parts);
    if (!text) continue;
    if (role === "user") out.allUser.push(text);
    else if (role === "system" || role === "developer") out.system.push(text);
  }
}

export function extractPrompt(body: Json): PromptText {
  const out: PromptText = { lastUser: "", allUser: [], system: [], model: "", stream: false };

  // AI Gateway Universal Endpoint: an array of provider steps; inspect each step's query.
  if (Array.isArray(body)) {
    for (const step of body) {
      if (!isObj(step)) continue;
      const inner = extractPrompt(step.query);
      out.allUser.push(...inner.allUser);
      out.system.push(...inner.system);
      out.model ||= inner.model;
      out.stream ||= inner.stream;
    }
    // Fallback steps usually repeat the same conversation; dedupe.
    out.allUser = [...new Set(out.allUser)];
    out.system = [...new Set(out.system)];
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
