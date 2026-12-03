#!/usr/bin/env node
// Run a tenant's evaluation set against the live policy and fail (exit 1) below a minimum accuracy.
// Use it as a CI gate after policy changes.
//
//   GUARD_URL=https://topic-guard.example.com TENANT=acme ADMIN_KEY=tgk_... node scripts/eval.mjs --min 0.9
//   ... node scripts/eval.mjs --cases policy/evals.jsonl --min 0.9   # upload cases first (JSONL or JSON array)

import { readFile } from "node:fs/promises";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]?.startsWith("--") ? "true" : all[i + 1]]] : acc), []),
);
const BASE = (process.env.GUARD_URL ?? "").replace(/\/$/, "");
const TENANT = process.env.TENANT ?? args.tenant;
const KEY = process.env.ADMIN_KEY ?? process.env.ADMIN_TOKEN;
const MIN = Number(args.min ?? process.env.MIN_ACCURACY ?? 0);
if (!BASE || !TENANT || !KEY) {
  console.error("GUARD_URL, TENANT and ADMIN_KEY (or ADMIN_TOKEN) are required");
  process.exit(2);
}

async function api(path, init = {}) {
  const res = await fetch(`${BASE}/api/tenants/${TENANT}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path}: ${res.status} ${body?.error?.message ?? ""}`);
  return body;
}

if (args.cases) {
  const raw = (await readFile(args.cases, "utf8")).trim();
  const cases = raw.startsWith("[") ? JSON.parse(raw) : raw.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  await api("/evals", { method: "PUT", body: JSON.stringify({ cases }) });
  console.log(`uploaded ${cases.length} cases`);
}

const r = await api("/evals/run", { method: "POST", body: JSON.stringify({ minAccuracy: MIN || undefined }) });
const pct = (x) => (x === null || x === undefined ? "  -  " : `${(x * 100).toFixed(0).padStart(3)}%`);
console.log(`\npolicy v${r.version}: ${r.passed}/${r.total} passed, accuracy ${pct(r.accuracy)}, ${r.calls} model calls\n`);
if (r.labels.length) {
  console.log("reason                 TP  FP  FN  precision recall  F1");
  for (const l of r.labels)
    console.log(`${l.label.padEnd(22)} ${String(l.tp).padStart(3)} ${String(l.fp).padStart(3)} ${String(l.fn).padStart(3)}  ${pct(l.precision)}     ${pct(l.recall)}  ${pct(l.f1)}`);
}
const failed = r.results.filter((x) => !x.pass);
if (failed.length) {
  console.log("\nfailed cases:");
  for (const f of failed) console.log(`  expected ${f.expect.padEnd(5)} got ${f.got.padEnd(5)} [${f.reasons.join(",")}]  ${f.text.slice(0, 90)}`);
}
if (MIN && r.accuracy < MIN) {
  console.error(`\nFAIL: accuracy ${pct(r.accuracy)} is below the minimum ${pct(MIN)}`);
  process.exit(1);
}
console.log(MIN ? `\nPASS: accuracy meets the minimum ${pct(MIN)}` : "");
