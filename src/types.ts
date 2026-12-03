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

export interface Settings {
  name: string;
  /** AI Gateway id requests are forwarded to. Empty = platform default. */
  gatewayId: string;
  /** Optional authenticated-gateway token sent as cf-aig-authorization. Write-only. */
  gatewayToken: string;
  /** What to do when classification fails: allow the request (open) or block it (closed). */
  failMode: "open" | "closed";
  /** Inspect non-streaming model responses as well as prompts. */
  checkResponses: boolean;
  /** Which user content is classified: only the latest user turn, or every user turn. */
  inspectScope: "last_user" | "all_user";
  llamaGuard: {
    enabled: boolean;
    categories: Record<LlamaGuardCode, CategoryPolicy>;
  };
  /** Custom-topic judge (Llama 3.1 8B). When disabled, topics are kept but not evaluated. */
  judge: {
    enabled: boolean;
  };
  /** Max characters sent to the classifiers per check (head + tail are kept). */
  maxCheckChars: number;
  /** Seconds to cache identical verdicts (0 disables). */
  cacheTtlSeconds: number;
  /** Store a truncated snippet of inspected text in the event log. */
  logSnippets: boolean;
  /** Also record allowed requests in the event log (flagged/blocked are always recorded). */
  logAllowed: boolean;
  /** Message returned to clients when a request is blocked. */
  blockMessage: string;
}

export interface TenantConfigSnapshot {
  tenantId: string;
  version: number;
  settings: Settings;
  topics: Topic[];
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
}

export interface Reason {
  source: "topic" | "llama_guard";
  id: string;
  name: string;
  confidence?: number;
  action: Action;
}

export interface Decision {
  action: "block" | "flag" | "allow";
  reasons: Reason[];
  /** True when failMode was applied because a classifier errored. */
  failed: boolean;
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
}
