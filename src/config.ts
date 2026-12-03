import { LLAMA_GUARD_CATEGORIES, type Action, type LlamaGuardCode, type Settings, type Topic } from "./types";

export const MAX_TOPICS = 50;
export const LABEL_RE = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/;
export const TENANT_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const ACTIONS: Action[] = ["block", "flag", "ignore"];

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

/** Llama Guard defaults: severe harms are blocked, judgement-call categories are flagged. */
export function defaultSettings(name = ""): Settings {
  const block = new Set<LlamaGuardCode>(["S1", "S3", "S4", "S9", "S11"]);
  const categories = Object.fromEntries(
    (Object.keys(LLAMA_GUARD_CATEGORIES) as LlamaGuardCode[]).map((c) => [
      c,
      block.has(c) ? { prompt: "block", response: "block" } : { prompt: "flag", response: "flag" },
    ]),
  ) as Settings["llamaGuard"]["categories"];
  return {
    name,
    gatewayId: "",
    gatewayToken: "",
    failMode: "open",
    checkResponses: true,
    inspectScope: "last_user",
    llamaGuard: { enabled: true, categories },
    judge: { enabled: true },
    maxCheckChars: 8000,
    cacheTtlSeconds: 300,
    logSnippets: false,
    logAllowed: false,
    blockMessage: "This request was blocked by the organisation's AI usage policy.",
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function action(v: unknown, field: string): Action {
  if (typeof v === "string" && (ACTIONS as string[]).includes(v)) return v as Action;
  throw new ValidationError(`${field} must be one of ${ACTIONS.join(", ")}`);
}

function text(v: unknown, field: string, min: number, max: number): string {
  if (typeof v !== "string") throw new ValidationError(`${field} must be a string`);
  const t = v.trim();
  if (t.length < min || t.length > max) throw new ValidationError(`${field} must be ${min}-${max} characters`);
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(t)) throw new ValidationError(`${field} contains control characters`);
  return t;
}

export function validateTopic(input: unknown, existing?: Topic): Topic {
  if (!isObj(input)) throw new ValidationError("topic must be an object");
  const base: Partial<Topic> = existing ?? {};
  const label = input.label ?? base.label;
  if (typeof label !== "string" || !LABEL_RE.test(label))
    throw new ValidationError("label must be 2-40 chars: lowercase letters, digits, hyphens");
  const examplesRaw = input.examples ?? base.examples ?? [];
  if (!Array.isArray(examplesRaw) || examplesRaw.length > 10)
    throw new ValidationError("examples must be an array of at most 10 strings");
  const threshold = Number(input.threshold ?? base.threshold ?? 0.7);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
    throw new ValidationError("threshold must be between 0 and 1");
  return {
    label,
    description: text(input.description ?? base.description, "description", 3, 300),
    examples: examplesRaw.map((e, i) => text(e, `examples[${i}]`, 1, 300)),
    promptAction: action(input.promptAction ?? base.promptAction ?? "block", "promptAction"),
    responseAction: action(input.responseAction ?? base.responseAction ?? "flag", "responseAction"),
    threshold,
    enabled: (input.enabled ?? base.enabled ?? true) === true,
  };
}

export function validateTopicList(input: unknown): Topic[] {
  if (!Array.isArray(input)) throw new ValidationError("topics must be an array");
  if (input.length > MAX_TOPICS) throw new ValidationError(`at most ${MAX_TOPICS} topics are allowed`);
  const topics = input.map((t) => validateTopic(t));
  const seen = new Set<string>();
  for (const t of topics) {
    if (seen.has(t.label)) throw new ValidationError(`duplicate label: ${t.label}`);
    seen.add(t.label);
  }
  return topics;
}

/** Merge a partial settings patch into current settings, validating every field present. */
export function mergeSettings(current: Settings, patch: unknown): Settings {
  if (!isObj(patch)) throw new ValidationError("settings must be an object");
  const s: Settings = structuredClone(current);
  const p = patch;
  if (p.name !== undefined) s.name = text(p.name, "name", 0, 100);
  if (p.gatewayId !== undefined) {
    if (typeof p.gatewayId !== "string" || !/^[a-zA-Z0-9_-]{0,64}$/.test(p.gatewayId))
      throw new ValidationError("gatewayId must be 0-64 chars: letters, digits, _ or -");
    s.gatewayId = p.gatewayId;
  }
  if (p.gatewayToken !== undefined) {
    if (typeof p.gatewayToken !== "string" || p.gatewayToken.length > 500)
      throw new ValidationError("gatewayToken must be a string");
    s.gatewayToken = p.gatewayToken;
  }
  if (p.failMode !== undefined) {
    if (p.failMode !== "open" && p.failMode !== "closed") throw new ValidationError("failMode must be open or closed");
    s.failMode = p.failMode;
  }
  if (p.inspectScope !== undefined) {
    if (p.inspectScope !== "last_user" && p.inspectScope !== "all_user")
      throw new ValidationError("inspectScope must be last_user or all_user");
    s.inspectScope = p.inspectScope;
  }
  if (p.checkResponses !== undefined) s.checkResponses = p.checkResponses === true;
  if (p.logSnippets !== undefined) s.logSnippets = p.logSnippets === true;
  if (p.logAllowed !== undefined) s.logAllowed = p.logAllowed === true;
  if (p.blockMessage !== undefined) s.blockMessage = text(p.blockMessage, "blockMessage", 1, 500);
  if (p.maxCheckChars !== undefined) {
    const n = Number(p.maxCheckChars);
    if (!Number.isInteger(n) || n < 200 || n > 100_000) throw new ValidationError("maxCheckChars must be 200-100000");
    s.maxCheckChars = n;
  }
  if (p.cacheTtlSeconds !== undefined) {
    const n = Number(p.cacheTtlSeconds);
    if (!Number.isInteger(n) || n < 0 || n > 86_400) throw new ValidationError("cacheTtlSeconds must be 0-86400");
    s.cacheTtlSeconds = n;
  }
  if (p.judge !== undefined) {
    if (!isObj(p.judge)) throw new ValidationError("judge must be an object");
    if (p.judge.enabled !== undefined) {
      if (typeof p.judge.enabled !== "boolean") throw new ValidationError("judge.enabled must be a boolean");
      s.judge.enabled = p.judge.enabled;
    }
  }
  if (p.llamaGuard !== undefined) {
    if (!isObj(p.llamaGuard)) throw new ValidationError("llamaGuard must be an object");
    if (p.llamaGuard.enabled !== undefined) s.llamaGuard.enabled = p.llamaGuard.enabled === true;
    const cats = p.llamaGuard.categories;
    if (cats !== undefined) {
      if (!isObj(cats)) throw new ValidationError("llamaGuard.categories must be an object");
      for (const [code, pol] of Object.entries(cats)) {
        if (!(code in LLAMA_GUARD_CATEGORIES)) throw new ValidationError(`unknown Llama Guard category ${code}`);
        if (!isObj(pol)) throw new ValidationError(`llamaGuard.categories.${code} must be an object`);
        const cur = s.llamaGuard.categories[code as LlamaGuardCode];
        if (pol.prompt !== undefined) cur.prompt = action(pol.prompt, `${code}.prompt`);
        if (pol.response !== undefined) cur.response = action(pol.response, `${code}.response`);
      }
    }
  }
  return s;
}

/** Settings as shown to admins: secrets masked. */
export function publicSettings(s: Settings): Omit<Settings, "gatewayToken"> & { gatewayTokenSet: boolean } {
  const { gatewayToken, ...rest } = s;
  return { ...rest, gatewayTokenSet: gatewayToken.length > 0 };
}
