import {
  LLAMA_GUARD_CATEGORIES,
  type ClassifierResult,
  type Decision,
  type Direction,
  type Reason,
  type TenantConfigSnapshot,
} from "./types";

/** Turn classifier output into an enforcement decision using the tenant's policy. */
export function decide(cfg: TenantConfigSnapshot, direction: Direction, r: ClassifierResult): Decision {
  const reasons: Reason[] = [];

  if (r.llamaGuard && !r.llamaGuard.safe) {
    for (const code of r.llamaGuard.categories) {
      const action = cfg.settings.llamaGuard.categories[code]?.[direction] ?? "ignore";
      if (action === "ignore") continue;
      reasons.push({ source: "llama_guard", id: code, name: LLAMA_GUARD_CATEGORIES[code], action });
    }
  }

  if (r.topics) {
    for (const m of r.topics) {
      const topic = cfg.topics.find((t) => t.label === m.label);
      if (!topic || !topic.enabled || m.confidence < topic.threshold) continue;
      const action = direction === "prompt" ? topic.promptAction : topic.responseAction;
      if (action === "ignore") continue;
      reasons.push({ source: "topic", id: topic.label, name: topic.description, confidence: m.confidence, action });
    }
  }

  const failed = r.errors.length > 0;
  let action: Decision["action"] = reasons.some((x) => x.action === "block")
    ? "block"
    : reasons.length
      ? "flag"
      : "allow";

  // A classifier failed and nothing else already blocked: apply fail mode.
  if (failed && action !== "block") {
    if (cfg.settings.failMode === "closed") action = "block";
    else if (action === "allow") action = "flag";
  }
  return { action, reasons, failed };
}

/** Compact, log-friendly summary like "competitors,S9". */
export function reasonSummary(d: Decision, max = 200): string {
  return d.reasons
    .map((r) => r.id)
    .join(",")
    .slice(0, max);
}
