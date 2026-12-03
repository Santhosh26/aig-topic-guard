#!/usr/bin/env node
// Policy as code for Topic Guard tenants.
//
//   node scripts/policy.mjs export > policy/acme.json      # current policy (no secrets)
//   node scripts/policy.mjs diff   policy/acme.json        # what would change
//   node scripts/policy.mjs apply  policy/acme.json        # validate + apply atomically (new version)
//   node scripts/policy.mjs rollback 12                    # restore version 12
//
// Env: GUARD_URL, TENANT, ADMIN_KEY (tenant admin key) or ADMIN_TOKEN (platform).

import { readFile } from "node:fs/promises";

const [cmd, arg] = process.argv.slice(2);
const BASE = (process.env.GUARD_URL ?? "").replace(/\/$/, "");
const TENANT = process.env.TENANT;
const KEY = process.env.ADMIN_KEY ?? process.env.ADMIN_TOKEN;
if (!BASE || !TENANT || !KEY || !cmd) {
  console.error("usage: GUARD_URL=… TENANT=… ADMIN_KEY=… node scripts/policy.mjs export|diff <file>|apply <file>|rollback <version>");
  process.exit(2);
}

async function api(path, init = {}) {
  const res = await fetch(`${BASE}/api/tenants/${TENANT}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} ${body?.error?.message ?? body?.error?.code ?? ""}`);
  return body;
}

const VOLATILE = new Set(["format", "tenantId", "version", "exportedAt"]);
function flatten(obj, prefix = "", out = {}) {
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) if (!(prefix === "" && VOLATILE.has(k))) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else out[prefix] = JSON.stringify(obj);
  return out;
}
const keyed = (doc) => ({
  ...doc,
  topics: Object.fromEntries((doc.topics ?? []).map((t) => [t.label, t])),
  rules: Object.fromEntries((doc.rules ?? []).map((r) => [r.id, r])),
  overrides: Object.fromEntries((doc.overrides ?? []).map((o) => [o.id, o])),
  evals: (doc.evals ?? []).length,
});

try {
  if (cmd === "export") {
    console.log(JSON.stringify(await api("/policy"), null, 2));
  } else if (cmd === "diff" || cmd === "apply") {
    if (!arg) throw new Error(`${cmd} needs a file`);
    const desired = JSON.parse(await readFile(arg, "utf8"));
    const current = await api("/policy");
    const a = flatten(keyed(current));
    const b = flatten(keyed({ ...current, ...desired }));
    const changes = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();
    if (!changes.length) {
      console.log("no changes");
      process.exit(0);
    }
    for (const k of changes) console.log(`~ ${k}\n    - ${a[k] ?? "(absent)"}\n    + ${b[k] ?? "(absent)"}`);
    if (cmd === "apply") {
      const applied = await api("/policy", { method: "PUT", body: JSON.stringify(desired) });
      console.log(`\napplied ${changes.length} change(s): now version ${applied.version}`);
    } else {
      console.log(`\n${changes.length} change(s). Run "apply" to apply.`);
    }
  } else if (cmd === "rollback") {
    const v = Number(arg);
    if (!Number.isInteger(v)) throw new Error("rollback needs a version number");
    const r = await api(`/versions/${v}/rollback`, { method: "POST" });
    console.log(`rolled back to v${v}: now version ${r.version}`);
  } else {
    throw new Error(`unknown command ${cmd}`);
  }
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
