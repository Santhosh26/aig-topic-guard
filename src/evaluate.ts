import type { ClassifierOptions } from "./classifier";
import { checkText } from "./guard";
import type { EvalCase } from "./tenant";
import type { TenantConfigSnapshot } from "./types";

export interface EvalCaseResult {
  index: number;
  text: string;
  direction: "prompt" | "response";
  expect: EvalCase["expect"];
  got: EvalCase["expect"];
  pass: boolean;
  reasons: string[];
  missing: string[];
  unexpected: string[];
  errors: string[];
  latencyMs: number;
  note?: string;
}

export interface LabelScore {
  label: string;
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
}

export interface EvalSummary {
  version: number;
  ranAt: string;
  total: number;
  passed: number;
  accuracy: number;
  errors: number;
  calls: number;
  confusion: Record<EvalCase["expect"], Record<EvalCase["expect"], number>>;
  labels: LabelScore[];
  results: EvalCaseResult[];
}

const ratio = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 1000 : null);

/**
 * Run the evaluation set against the live policy in enforce mode (monitor flags count as the
 * block they would have been), without the verdict cache, and score it.
 */
export async function runEval(cfg: TenantConfigSnapshot, cases: EvalCase[], opts: ClassifierOptions, concurrency = 4): Promise<EvalSummary> {
  const enforced: TenantConfigSnapshot = { ...cfg, settings: { ...cfg.settings, mode: "enforce", cacheTtlSeconds: 0 } };
  const results: EvalCaseResult[] = new Array(cases.length);
  let calls = 0;
  let next = 0;
  const worker = async () => {
    while (next < cases.length) {
      const i = next++;
      const c = cases[i]!;
      const started = Date.now();
      const out = await checkText(enforced, c.direction, c.text, c.promptContext, { ...opts, cache: undefined });
      calls += out.result.calls;
      const d = out.decision;
      const got: EvalCase["expect"] = d.action === "flag" && d.wouldBlock ? "block" : d.action;
      const reasons = d.reasons.map((r) => r.id);
      const expected = c.reasons ?? [];
      const missing = expected.filter((r) => !reasons.includes(r));
      const unexpected = c.reasons ? reasons.filter((r) => !expected.includes(r)) : [];
      results[i] = {
        index: i,
        text: c.text.slice(0, 200),
        direction: c.direction,
        expect: c.expect,
        got,
        pass: got === c.expect && missing.length === 0,
        reasons,
        missing,
        unexpected,
        errors: out.result.errors,
        latencyMs: Date.now() - started,
        note: c.note,
      };
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, 8)) }, worker));

  const confusion = { block: { block: 0, flag: 0, allow: 0 }, flag: { block: 0, flag: 0, allow: 0 }, allow: { block: 0, flag: 0, allow: 0 } };
  const label = new Map<string, { tp: number; fp: number; fn: number }>();
  const bump = (l: string, k: "tp" | "fp" | "fn") => {
    const s = label.get(l) ?? { tp: 0, fp: 0, fn: 0 };
    s[k]++;
    label.set(l, s);
  };
  results.forEach((r, i) => {
    confusion[r.expect][r.got]++;
    const c = cases[i]!;
    // Label-level scoring only where the expected labels are known.
    if (!c.reasons && c.expect !== "allow") return;
    const expected = c.reasons ?? [];
    for (const l of expected) bump(l, r.reasons.includes(l) ? "tp" : "fn");
    for (const l of r.reasons) if (!expected.includes(l)) bump(l, "fp");
  });
  const labels: LabelScore[] = [...label].map(([l, s]) => {
    const precision = ratio(s.tp, s.tp + s.fp);
    const recall = ratio(s.tp, s.tp + s.fn);
    const f1 = precision !== null && recall !== null && precision + recall > 0 ? Math.round(((2 * precision * recall) / (precision + recall)) * 1000) / 1000 : null;
    return { label: l, ...s, precision, recall, f1 };
  });
  labels.sort((a, b) => a.label.localeCompare(b.label));
  const passed = results.filter((r) => r.pass).length;
  return {
    version: cfg.version,
    ranAt: new Date().toISOString(),
    total: results.length,
    passed,
    accuracy: results.length ? Math.round((passed / results.length) * 1000) / 1000 : 0,
    errors: results.filter((r) => r.errors.length).length,
    calls,
    confusion,
    labels,
    results,
  };
}
