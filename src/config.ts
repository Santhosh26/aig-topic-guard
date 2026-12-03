import {
  LLAMA_GUARD_CATEGORIES,
  type Action,
  type LlamaGuardCode,
  type Override,
  type Rule,
  type Settings,
  type Topic,
} from "./types";

export const MAX_TOPICS = 50;
export const MAX_RULES = 100;
export const MAX_OVERRIDES = 50;
export const LABEL_RE = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/;
export const TENANT_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
export const MODEL_RE = /^@(cf|hf)\/[A-Za-z0-9._\-/]{3,120}$/;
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
    mode: "enforce",
    failMode: "open",
    classifierTimeoutMs: 4000,
    checkResponses: true,
    inspectScope: "recent_user",
    inspectTurns: 3,
    inspectSystem: false,
    inspectTools: false,
    llamaGuard: { enabled: true, categories },
    judge: { enabled: true },
    models: { guard: "", judge: "" },
    maxCheckChars: 8000,
    maxChunks: 4,
    stream: { enabled: true, mode: "async", windowChars: 1500 },
    cacheTtlSeconds: 300,
    logSnippets: false,
    logAllowed: false,
    blockMessage: "This request was blocked by the organisation's AI usage policy.",
    limits: { requestsPerMinute: 0, keyRequestsPerMinute: 0, dailyClassifierCalls: 0 },
    alerts: { webhookUrl: "", onBlock: false, onFailOpen: true, onRateLimit: true, minIntervalSeconds: 300 },
    export: { webhookUrl: "", secret: "", workersLogs: false },
    adminEmails: [],
  };
}

/**
 * Fill settings saved by older releases with defaults. Existing tenants keep the behaviour they
 * were created with where it matters (inspectScope stays last_user unless they change it).
 */
export function normalizeSettings(saved: Partial<Settings> | null): Settings {
  const d = defaultSettings();
  if (!saved) return d;
  return {
    ...d,
    ...saved,
    inspectScope: saved.inspectScope ?? "last_user",
    llamaGuard: {
      enabled: saved.llamaGuard?.enabled ?? d.llamaGuard.enabled,
      categories: { ...d.llamaGuard.categories, ...(saved.llamaGuard?.categories ?? {}) },
    },
    judge: { ...d.judge, ...(saved.judge ?? {}) },
    models: { ...d.models, ...(saved.models ?? {}) },
    stream: { ...d.stream, ...(saved.stream ?? {}) },
    limits: { ...d.limits, ...(saved.limits ?? {}) },
    alerts: { ...d.alerts, ...(saved.alerts ?? {}) },
    export: { ...d.export, ...(saved.export ?? {}) },
    adminEmails: saved.adminEmails ?? [],
  };
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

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

function int(v: unknown, field: string, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ValidationError(`${field} must be an integer ${min}-${max}`);
  return n;
}

function bool(v: unknown, field: string): boolean {
  if (typeof v !== "boolean") throw new ValidationError(`${field} must be a boolean`);
  return v;
}

function oneOf<T extends string>(v: unknown, field: string, values: readonly T[]): T {
  if (typeof v === "string" && (values as readonly string[]).includes(v)) return v as T;
  throw new ValidationError(`${field} must be one of ${values.join(", ")}`);
}

function httpsUrl(v: unknown, field: string): string {
  if (typeof v !== "string") throw new ValidationError(`${field} must be a string`);
  if (v === "") return "";
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ValidationError(`${field} must be a valid URL`);
  }
  if (u.protocol !== "https:") throw new ValidationError(`${field} must use https`);
  if (v.length > 500) throw new ValidationError(`${field} is too long`);
  return v;
}

function model(v: unknown, field: string, mustContain?: string): string {
  if (v === "") return "";
  if (typeof v !== "string" || !MODEL_RE.test(v)) throw new ValidationError(`${field} must be a Workers AI model id like @cf/meta/...`);
  if (mustContain && !v.includes(mustContain)) throw new ValidationError(`${field} must be a ${mustContain} model`);
  return v;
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
    monitor: (input.monitor ?? base.monitor ?? false) === true,
  };
}

function uniqueLabels<T>(items: T[], key: (t: T) => string, what: string): T[] {
  const seen = new Set<string>();
  for (const t of items) {
    const k = key(t);
    if (seen.has(k)) throw new ValidationError(`duplicate ${what}: ${k}`);
    seen.add(k);
  }
  return items;
}

export function validateTopicList(input: unknown): Topic[] {
  if (!Array.isArray(input)) throw new ValidationError("topics must be an array");
  if (input.length > MAX_TOPICS) throw new ValidationError(`at most ${MAX_TOPICS} topics are allowed`);
  return uniqueLabels(input.map((t) => validateTopic(t)), (t) => t.label, "label");
}

/** Build the RegExp for a rule. Keyword rules are escaped literals matched as whole words. */
export function ruleRegex(r: Pick<Rule, "kind" | "pattern" | "flags">, global = false): RegExp {
  if (r.kind === "keywords") {
    const terms = r.pattern
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean)
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"));
    return new RegExp(`(?<![\\p{L}\\p{N}])(?:${terms.join("|")})(?![\\p{L}\\p{N}])`, `iu${global ? "g" : ""}`);
  }
  const flags = [...new Set((r.flags + (global ? "g" : "")).split(""))].join("");
  return new RegExp(r.pattern, flags);
}

export function validateRule(input: unknown): Rule {
  if (!isObj(input)) throw new ValidationError("rule must be an object");
  const id = input.id;
  if (typeof id !== "string" || !LABEL_RE.test(id)) throw new ValidationError("rule id must be 2-40 chars: lowercase letters, digits, hyphens");
  const kind = oneOf(input.kind ?? "keywords", "kind", ["keywords", "regex"] as const);
  const pattern = text(input.pattern, `rule ${id} pattern`, 1, 500);
  const flags = typeof input.flags === "string" ? input.flags : "i";
  if (!/^[imsu]*$/.test(flags)) throw new ValidationError(`rule ${id} flags may only contain i, m, s, u`);
  if (kind === "keywords" && !pattern.split(",").some((t) => t.trim())) throw new ValidationError(`rule ${id} needs at least one keyword`);
  try {
    ruleRegex({ kind, pattern, flags }, true);
  } catch (e) {
    throw new ValidationError(`rule ${id} has an invalid pattern: ${(e as Error).message}`);
  }
  const act = oneOf(input.action ?? "flag", "action", ["block", "flag", "allow", "redact"] as const);
  return {
    id,
    kind,
    pattern,
    flags: kind === "regex" ? flags : "",
    direction: oneOf(input.direction ?? "prompt", "direction", ["prompt", "response", "both"] as const),
    action: act,
    replacement: typeof input.replacement === "string" ? input.replacement.slice(0, 100) : "[REDACTED]",
    enabled: input.enabled !== false,
    description: typeof input.description === "string" ? input.description.slice(0, 300) : "",
  };
}

export function validateRuleList(input: unknown): Rule[] {
  if (!Array.isArray(input)) throw new ValidationError("rules must be an array");
  if (input.length > MAX_RULES) throw new ValidationError(`at most ${MAX_RULES} rules are allowed`);
  return uniqueLabels(input.map(validateRule), (r) => r.id, "rule id");
}

const GLOB_RE = /^[A-Za-z0-9@._\-/*?:]{1,200}$/;

export function validateOverride(input: unknown): Override {
  if (!isObj(input)) throw new ValidationError("override must be an object");
  const id = input.id;
  if (typeof id !== "string" || !LABEL_RE.test(id)) throw new ValidationError("override id must be 2-40 chars: lowercase letters, digits, hyphens");
  const m = input.match;
  if (!isObj(m)) throw new ValidationError(`override ${id} needs a match object`);
  const match: Override["match"] = {};
  if (m.path !== undefined && m.path !== "") {
    if (typeof m.path !== "string" || !GLOB_RE.test(m.path)) throw new ValidationError(`override ${id} match.path is invalid`);
    match.path = m.path;
  }
  if (m.model !== undefined && m.model !== "") {
    if (typeof m.model !== "string" || !GLOB_RE.test(m.model)) throw new ValidationError(`override ${id} match.model is invalid`);
    match.model = m.model;
  }
  if (m.keyNames !== undefined) {
    if (!Array.isArray(m.keyNames) || m.keyNames.length > 20 || m.keyNames.some((k) => typeof k !== "string" || !k.trim()))
      throw new ValidationError(`override ${id} match.keyNames must be an array of key names`);
    if (m.keyNames.length) match.keyNames = m.keyNames.map((k) => String(k).trim().slice(0, 100));
  }
  if (m.metadata !== undefined) {
    if (!isObj(m.metadata) || Object.keys(m.metadata).length > 5) throw new ValidationError(`override ${id} match.metadata must be an object of up to 5 entries`);
    const md: Record<string, string> = {};
    for (const [k, v] of Object.entries(m.metadata)) md[k.slice(0, 64)] = String(v).slice(0, 200);
    if (Object.keys(md).length) match.metadata = md;
  }
  if (!Object.keys(match).length) throw new ValidationError(`override ${id} must match on at least one of path, model, keyNames, metadata`);

  const out: Override = { id, description: typeof input.description === "string" ? input.description.slice(0, 300) : "", enabled: input.enabled !== false, match };
  if (input.topics !== undefined) {
    if (!isObj(input.topics)) throw new ValidationError(`override ${id} topics must be an object keyed by label`);
    out.topics = {};
    for (const [label, t] of Object.entries(input.topics)) {
      if (!LABEL_RE.test(label) || !isObj(t)) throw new ValidationError(`override ${id} topics.${label} is invalid`);
      const o: NonNullable<Override["topics"]>[string] = {};
      if (t.prompt !== undefined) o.prompt = action(t.prompt, `${id}.topics.${label}.prompt`);
      if (t.response !== undefined) o.response = action(t.response, `${id}.topics.${label}.response`);
      if (t.enabled !== undefined) o.enabled = bool(t.enabled, `${id}.topics.${label}.enabled`);
      out.topics[label] = o;
    }
  }
  if (input.llamaGuard !== undefined) {
    if (!isObj(input.llamaGuard)) throw new ValidationError(`override ${id} llamaGuard must be an object`);
    out.llamaGuard = { enabled: bool(input.llamaGuard.enabled, `${id}.llamaGuard.enabled`) };
  }
  if (input.judge !== undefined) {
    if (!isObj(input.judge)) throw new ValidationError(`override ${id} judge must be an object`);
    out.judge = { enabled: bool(input.judge.enabled, `${id}.judge.enabled`) };
  }
  if (input.mode !== undefined) out.mode = oneOf(input.mode, `${id}.mode`, ["enforce", "monitor"] as const);
  return out;
}

export function validateOverrideList(input: unknown): Override[] {
  if (!Array.isArray(input)) throw new ValidationError("overrides must be an array");
  if (input.length > MAX_OVERRIDES) throw new ValidationError(`at most ${MAX_OVERRIDES} overrides are allowed`);
  return uniqueLabels(input.map(validateOverride), (o) => o.id, "override id");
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
  if (p.mode !== undefined) s.mode = oneOf(p.mode, "mode", ["enforce", "monitor"] as const);
  if (p.failMode !== undefined) {
    if (p.failMode !== "open" && p.failMode !== "closed") throw new ValidationError("failMode must be open or closed");
    s.failMode = p.failMode;
  }
  if (p.classifierTimeoutMs !== undefined) s.classifierTimeoutMs = int(p.classifierTimeoutMs, "classifierTimeoutMs", 200, 30_000);
  if (p.inspectScope !== undefined)
    s.inspectScope = oneOf(p.inspectScope, "inspectScope", ["last_user", "recent_user", "all_user"] as const);
  if (p.inspectTurns !== undefined) s.inspectTurns = int(p.inspectTurns, "inspectTurns", 1, 50);
  if (p.inspectSystem !== undefined) s.inspectSystem = bool(p.inspectSystem, "inspectSystem");
  if (p.inspectTools !== undefined) s.inspectTools = bool(p.inspectTools, "inspectTools");
  if (p.checkResponses !== undefined) s.checkResponses = p.checkResponses === true;
  if (p.logSnippets !== undefined) s.logSnippets = p.logSnippets === true;
  if (p.logAllowed !== undefined) s.logAllowed = p.logAllowed === true;
  if (p.blockMessage !== undefined) s.blockMessage = text(p.blockMessage, "blockMessage", 1, 500);
  if (p.maxCheckChars !== undefined) {
    const n = Number(p.maxCheckChars);
    if (!Number.isInteger(n) || n < 200 || n > 100_000) throw new ValidationError("maxCheckChars must be 200-100000");
    s.maxCheckChars = n;
  }
  if (p.maxChunks !== undefined) s.maxChunks = int(p.maxChunks, "maxChunks", 1, 20);
  if (p.cacheTtlSeconds !== undefined) {
    const n = Number(p.cacheTtlSeconds);
    if (!Number.isInteger(n) || n < 0 || n > 86_400) throw new ValidationError("cacheTtlSeconds must be 0-86400");
    s.cacheTtlSeconds = n;
  }
  if (p.judge !== undefined) {
    if (!isObj(p.judge)) throw new ValidationError("judge must be an object");
    if (p.judge.enabled !== undefined) s.judge.enabled = bool(p.judge.enabled, "judge.enabled");
  }
  if (p.models !== undefined) {
    if (!isObj(p.models)) throw new ValidationError("models must be an object");
    if (p.models.guard !== undefined) s.models.guard = model(p.models.guard, "models.guard", "llama-guard");
    if (p.models.judge !== undefined) s.models.judge = model(p.models.judge, "models.judge");
  }
  if (p.stream !== undefined) {
    if (!isObj(p.stream)) throw new ValidationError("stream must be an object");
    if (p.stream.enabled !== undefined) s.stream.enabled = bool(p.stream.enabled, "stream.enabled");
    if (p.stream.mode !== undefined) s.stream.mode = oneOf(p.stream.mode, "stream.mode", ["buffered", "async"] as const);
    if (p.stream.windowChars !== undefined) s.stream.windowChars = int(p.stream.windowChars, "stream.windowChars", 200, 20_000);
  }
  if (p.limits !== undefined) {
    if (!isObj(p.limits)) throw new ValidationError("limits must be an object");
    if (p.limits.requestsPerMinute !== undefined) s.limits.requestsPerMinute = int(p.limits.requestsPerMinute, "limits.requestsPerMinute", 0, 1_000_000);
    if (p.limits.keyRequestsPerMinute !== undefined) s.limits.keyRequestsPerMinute = int(p.limits.keyRequestsPerMinute, "limits.keyRequestsPerMinute", 0, 1_000_000);
    if (p.limits.dailyClassifierCalls !== undefined) s.limits.dailyClassifierCalls = int(p.limits.dailyClassifierCalls, "limits.dailyClassifierCalls", 0, 100_000_000);
  }
  if (p.alerts !== undefined) {
    if (!isObj(p.alerts)) throw new ValidationError("alerts must be an object");
    const a = p.alerts;
    if (a.webhookUrl !== undefined) s.alerts.webhookUrl = httpsUrl(a.webhookUrl, "alerts.webhookUrl");
    if (a.onBlock !== undefined) s.alerts.onBlock = bool(a.onBlock, "alerts.onBlock");
    if (a.onFailOpen !== undefined) s.alerts.onFailOpen = bool(a.onFailOpen, "alerts.onFailOpen");
    if (a.onRateLimit !== undefined) s.alerts.onRateLimit = bool(a.onRateLimit, "alerts.onRateLimit");
    if (a.minIntervalSeconds !== undefined) s.alerts.minIntervalSeconds = int(a.minIntervalSeconds, "alerts.minIntervalSeconds", 10, 86_400);
  }
  if (p.export !== undefined) {
    if (!isObj(p.export)) throw new ValidationError("export must be an object");
    const x = p.export;
    if (x.webhookUrl !== undefined) s.export.webhookUrl = httpsUrl(x.webhookUrl, "export.webhookUrl");
    if (x.secret !== undefined) {
      if (typeof x.secret !== "string" || x.secret.length > 200) throw new ValidationError("export.secret must be a string up to 200 chars");
      s.export.secret = x.secret;
    }
    if (x.workersLogs !== undefined) s.export.workersLogs = bool(x.workersLogs, "export.workersLogs");
  }
  if (p.adminEmails !== undefined) {
    if (!Array.isArray(p.adminEmails) || p.adminEmails.length > 100) throw new ValidationError("adminEmails must be an array of up to 100 emails");
    s.adminEmails = [...new Set(p.adminEmails.map((e) => {
      const v = String(e).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) || v.length > 200) throw new ValidationError(`invalid email: ${String(e).slice(0, 50)}`);
      return v;
    }))];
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

export type PublicSettings = Omit<Settings, "gatewayToken" | "export"> & {
  gatewayTokenSet: boolean;
  export: Omit<Settings["export"], "secret"> & { secretSet: boolean };
};

/** Settings as shown to admins: secrets masked. */
export function publicSettings(s: Settings): PublicSettings {
  const { gatewayToken, export: ex, ...rest } = s;
  const { secret, ...exRest } = ex;
  return { ...rest, gatewayTokenSet: gatewayToken.length > 0, export: { ...exRest, secretSet: secret.length > 0 } };
}

/** Settings with secrets removed entirely (for versions, audit and export files). */
export function stripSecrets(s: Settings): Settings {
  return { ...s, gatewayToken: "", export: { ...s.export, secret: "" } };
}
