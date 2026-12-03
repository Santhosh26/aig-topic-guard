export type Action = "block" | "flag" | "ignore";
export type Direction = "prompt" | "response";
export type Role = "admin" | "proxy";

/** A tenant-defined custom topic, evaluated by the LLM judge. */
export interface Topic {
  /** Short identifier used in logs, metadata and rules: lowercase letters, digits, hyphens. */
  label: string;
  /** Natural-language description of the user intent to detect. */
  description: string;
  /** Optional example phrases that should match (improves recall). */
  examples: string[];
  /** Action when a prompt matches. */
  promptAction: Action;
  /** Action when a model response matches. */
  responseAction: Action;
  /** Minimum judge confidence (0-1) that counts as a match. */
  threshold: number;
  enabled: boolean;
  /** Monitor only: matches are logged as "would block" but never blocked. */
  monitor: boolean;
}

/** Llama Guard 3 hazard categories (fixed taxonomy enforced by the model). */
export const LLAMA_GUARD_CATEGORIES = {
  S1: "Violent Crimes",
  S2: "Non-Violent Crimes",
  S3: "Sex-Related Crimes",
  S4: "Child Sexual Exploitation",
  S5: "Defamation",
  S6: "Specialized Advice",
  S7: "Privacy",
  S8: "Intellectual Property",
  S9: "Indiscriminate Weapons",
  S10: "Hate",
  S11: "Suicide & Self-Harm",
  S12: "Sexual Content",
  S13: "Elections",
  S14: "Code Interpreter Abuse",
} as const;
export type LlamaGuardCode = keyof typeof LLAMA_GUARD_CATEGORIES;

export interface CategoryPolicy {
  prompt: Action;
  response: Action;
}

/** Deterministic keyword / regex rule evaluated before the AI classifiers (no model cost). */
export interface Rule {
  id: string;
  /** "keywords": comma-separated literal terms (case-insensitive, whole word). "regex": a JS regular expression. */
  kind: "keywords" | "regex";
  pattern: string;
  /** Regex flags (regex rules only); "i" is common. "g" is always added for redaction. */
  flags: string;
  direction: "prompt" | "response" | "both";
  /** allow = skip AI classification for this text; redact = replace matches and forward. */
  action: "block" | "flag" | "allow" | "redact";
  /** Replacement text for redact rules. */
  replacement: string;
  enabled: boolean;
  description: string;
}

export type TopicOverride = { prompt?: Action; response?: Action; enabled?: boolean };

/**
 * Conditional policy layer, applied on top of the base policy when its match criteria hold.
 * All criteria present must match. Multiple overrides apply in order (later wins).
 */
export interface Override {
  id: string;
  description: string;
  enabled: boolean;
  match: {
    /** Glob on the upstream path, e.g. "openai/*" or "compat/chat/completions". */
    path?: string;
    /** Glob on the model name, e.g. "gpt-4o*" or "@cf/meta/*". */
    model?: string;
    /** Proxy key names (trusted: set by the tenant admin). */
    keyNames?: string[];
    /** cf-aig-metadata entries the request must carry (set by the calling app). */
    metadata?: Record<string, string>;
  };
  topics?: Record<string, TopicOverride>;
  llamaGuard?: { enabled?: boolean };
  judge?: { enabled?: boolean };
  mode?: "enforce" | "monitor";
}

export interface Settings {
  name: string;
  /** AI Gateway id requests are forwarded to. Empty = platform default. */
  gatewayId: string;
  /** Optional authenticated-gateway token sent as cf-aig-authorization. Write-only. */
  gatewayToken: string;
  /** enforce = block per policy; monitor = never block, record what would have been blocked. */
  mode: "enforce" | "monitor";
  /** What to do when classification fails: allow the request (open) or block it (closed). */
  failMode: "open" | "closed";
  /** Per-call deadline for each classifier model; a timeout counts as a classifier failure. */
  classifierTimeoutMs: number;
  /** Inspect model responses as well as prompts. */
  checkResponses: boolean;
  /** Which user content is classified. */
  inspectScope: "last_user" | "recent_user" | "all_user";
  /** Number of most recent user turns for inspectScope=recent_user. */
  inspectTurns: number;
  /** Also classify system/developer instructions and tool/function results. */
  inspectSystem: boolean;
  inspectTools: boolean;
  llamaGuard: {
    enabled: boolean;
    categories: Record<LlamaGuardCode, CategoryPolicy>;
  };
  /** Custom-topic judge (Llama 3.1 8B). When disabled, topics are kept but not evaluated. */
  judge: {
    enabled: boolean;
  };
  /** Workers AI models; empty = platform default. */
  models: { guard: string; judge: string };
  /** Characters per classifier call. Longer text is split into chunks. */
  maxCheckChars: number;
  /** Max chunks per check; beyond that, evenly spaced chunks (always incl. first and last) are checked. */
  maxChunks: number;
  /** Streaming responses: classify the text in windows while it streams. */
  stream: {
    enabled: boolean;
    /** buffered = hold output until each window passes (no leak, adds latency); async = forward immediately, cut the stream on a block. */
    mode: "buffered" | "async";
    windowChars: number;
  };
  /** Seconds to cache identical verdicts (0 disables). */
  cacheTtlSeconds: number;
  /** Store a truncated snippet of inspected text in the event log. */
  logSnippets: boolean;
  /** Also record allowed requests in the event log (flagged/blocked are always recorded). */
  logAllowed: boolean;
  /** Message returned to clients when a request is blocked. */
  blockMessage: string;
  limits: {
    /** Tenant-wide proxy requests per minute (0 = unlimited). */
    requestsPerMinute: number;
    /** Per proxy key requests per minute (0 = unlimited). */
    keyRequestsPerMinute: number;
    /** Classifier model calls per UTC day (0 = unlimited). Beyond it, failMode applies. */
    dailyClassifierCalls: number;
  };
  alerts: {
    /** https URL; Slack incoming webhooks work (payload has a `text` field). */
    webhookUrl: string;
    onBlock: boolean;
    onFailOpen: boolean;
    onRateLimit: boolean;
    /** At most one alert per kind in this window. */
    minIntervalSeconds: number;
  };
  export: {
    /** https URL that receives batches of events (POST JSON, HMAC-signed). */
    webhookUrl: string;
    /** HMAC-SHA256 secret for x-topic-guard-signature. Write-only. */
    secret: string;
    /** Also write each event as structured JSON to Workers Logs (Logpush-able). */
    workersLogs: boolean;
  };
  /** Emails allowed to administer this tenant when signed in through Cloudflare Access. */
  adminEmails: string[];
}

export interface TenantConfigSnapshot {
  tenantId: string;
  version: number;
  settings: Settings;
  topics: Topic[];
  rules: Rule[];
  overrides: Override[];
  /** Ids of overrides applied to this snapshot (set by applyOverrides). */
  applied?: string[];
}

export interface TopicMatch {
  label: string;
  confidence: number;
}

export interface ClassifierResult {
  /** Llama Guard verdict; null when not run. */
  llamaGuard: { safe: boolean; categories: LlamaGuardCode[]; raw: string } | null;
  /** Custom topic matches from the judge; null when not run. */
  topics: TopicMatch[] | null;
  errors: string[];
  cached: boolean;
  latencyMs: number;
  /** Model calls made (0 on a cache hit). */
  calls: number;
  /** Number of chunks classified, and whether some of the text was skipped. */
  chunks: number;
  truncated: boolean;
}

export interface Reason {
  source: "topic" | "llama_guard" | "rule";
  id: string;
  name: string;
  confidence?: number;
  action: "block" | "flag" | "redact";
  /** True when the reason would block but monitor mode downgraded it. */
  monitor?: boolean;
}

export interface Decision {
  action: "block" | "flag" | "allow";
  reasons: Reason[];
  /** True when failMode was applied because a classifier errored. */
  failed: boolean;
  /** True when enforcement would have blocked but monitor mode allowed it. */
  wouldBlock: boolean;
}

export interface GuardEvent {
  ts: number;
  requestId: string;
  direction: Direction;
  action: Decision["action"];
  reasons: Reason[];
  errors: string[];
  latencyMs: number;
  cached: boolean;
  path: string;
  model: string;
  snippet: string;
  wouldBlock?: boolean;
  keyName?: string;
  overrides?: string[];
  stream?: boolean;
}

/** Usage summary sent to the tenant DO after each request (metrics, budget, alerts). */
export interface UsageReport {
  checks: { direction: Direction; action: Decision["action"]; latencyMs: number; failed: boolean; wouldBlock: boolean; reasons: string[] }[];
  calls: number;
  keyId?: string;
}

export interface KeyIdentity {
  id: string;
  name: string;
  role: Role;
}
