import { ruleRegex } from "./config";
import type { Direction, Reason, Rule } from "./types";

export interface RuleOutcome {
  /** Reasons for block / flag / redact matches. */
  reasons: Reason[];
  /** An allow rule matched (and nothing blocked): skip the AI classifiers for this text. */
  allow: boolean;
  /** Redact rules that matched; apply them with redactText / mapText. */
  redactions: Rule[];
}

const compiled = new Map<string, RegExp>();
function re(rule: Rule, global: boolean): RegExp {
  const key = `${rule.kind}\u0000${rule.pattern}\u0000${rule.flags}\u0000${global}`;
  let r = compiled.get(key);
  if (!r) {
    r = ruleRegex(rule, global);
    if (compiled.size > 2000) compiled.clear();
    compiled.set(key, r);
  }
  r.lastIndex = 0;
  return r;
}

const applies = (r: Rule, d: Direction) => r.enabled && (r.direction === "both" || r.direction === d);

/**
 * Evaluate deterministic rules against text. Rules are cheap (no model call) and run first:
 * a block rule stops the request without any AI cost; an allow rule skips classification.
 */
export function evaluateRules(rules: Rule[], direction: Direction, text: string): RuleOutcome {
  const out: RuleOutcome = { reasons: [], allow: false, redactions: [] };
  if (!text) return out;
  let allow = false;
  for (const rule of rules) {
    if (!applies(rule, direction)) continue;
    if (!re(rule, false).test(text)) continue;
    if (rule.action === "allow") allow = true;
    else {
      if (rule.action === "redact") out.redactions.push(rule);
      out.reasons.push({ source: "rule", id: rule.id, name: rule.description || rule.pattern.slice(0, 80), action: rule.action });
    }
  }
  out.allow = allow && !out.reasons.some((r) => r.action === "block");
  return out;
}

/** Replace every match of the given redact rules. */
export function redactText(rules: Rule[], text: string): string {
  let t = text;
  for (const rule of rules) t = t.replace(re(rule, true), rule.replacement);
  return t;
}
