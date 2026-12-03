import type { Override, TenantConfigSnapshot } from "./types";

export interface MatchContext {
  path: string;
  model: string;
  keyName?: string;
  metadata: Record<string, unknown>;
}

/** Simple glob: * matches any run of characters, ? one character. Case-insensitive. */
export function globMatch(glob: string, value: string): boolean {
  const rx = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${rx}$`, "i").test(value);
}

export function overrideMatches(o: Override, ctx: MatchContext): boolean {
  if (!o.enabled) return false;
  const m = o.match;
  if (m.path && !globMatch(m.path, ctx.path)) return false;
  if (m.model && !globMatch(m.model, ctx.model)) return false;
  if (m.keyNames && (!ctx.keyName || !m.keyNames.includes(ctx.keyName))) return false;
  if (m.metadata) {
    for (const [k, v] of Object.entries(m.metadata)) if (String(ctx.metadata[k] ?? "") !== v) return false;
  }
  return true;
}

export function parseMetadata(header: string | null): Record<string, unknown> {
  if (!header) return {};
  try {
    const v = JSON.parse(header);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/**
 * Return the effective policy for one request: the base snapshot with every matching override
 * applied in order. The snapshot itself is never mutated (it is shared across requests).
 */
export function applyOverrides(cfg: TenantConfigSnapshot, ctx: MatchContext): TenantConfigSnapshot {
  const matching = (cfg.overrides ?? []).filter((o) => overrideMatches(o, ctx));
  if (!matching.length) return cfg;
  const settings = structuredClone(cfg.settings);
  const topics = cfg.topics.map((t) => ({ ...t }));
  for (const o of matching) {
    if (o.mode) settings.mode = o.mode;
    if (o.llamaGuard?.enabled !== undefined) settings.llamaGuard.enabled = o.llamaGuard.enabled;
    if (o.judge?.enabled !== undefined) settings.judge.enabled = o.judge.enabled;
    for (const [label, t] of Object.entries(o.topics ?? {})) {
      const topic = topics.find((x) => x.label === label);
      if (!topic) continue;
      if (t.prompt) topic.promptAction = t.prompt;
      if (t.response) topic.responseAction = t.response;
      if (t.enabled !== undefined) topic.enabled = t.enabled;
    }
  }
  return { ...cfg, settings, topics, applied: matching.map((o) => o.id) };
}
