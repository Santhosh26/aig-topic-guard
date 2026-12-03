import { classify, type ClassifierOptions } from "./classifier";
import { decide } from "./policy";
import { evaluateRules, redactText, type RuleOutcome } from "./rules";
import type { ClassifierResult, Decision, Direction, TenantConfigSnapshot } from "./types";

export interface CheckOutcome {
  decision: Decision;
  result: ClassifierResult;
  rules: RuleOutcome;
  /** Text after redaction (equal to the input when nothing was redacted). */
  text: string;
}

const noClassification = (): ClassifierResult => ({
  llamaGuard: null,
  topics: null,
  errors: [],
  cached: false,
  latencyMs: 0,
  calls: 0,
  chunks: 0,
  truncated: false,
});

/**
 * Full check of one text: deterministic rules first (free), then the AI classifiers on the
 * (possibly redacted) text, then the policy decision. A rule block or allow skips the models.
 */
export async function checkText(
  cfg: TenantConfigSnapshot,
  direction: Direction,
  text: string,
  promptContext: string | undefined,
  opts: ClassifierOptions,
): Promise<CheckOutcome> {
  const started = Date.now();
  const rules = evaluateRules(cfg.rules ?? [], direction, text);
  const redacted = rules.redactions.length ? redactText(rules.redactions, text) : text;
  const ruleBlock = rules.reasons.some((r) => r.action === "block");
  let result: ClassifierResult;
  if (ruleBlock || rules.allow) {
    result = noClassification();
    result.latencyMs = Date.now() - started;
  } else {
    result = await classify(cfg, { direction, text: redacted, promptContext }, opts);
  }
  return { decision: decide(cfg, direction, result, rules.reasons), result, rules, text: redacted };
}
