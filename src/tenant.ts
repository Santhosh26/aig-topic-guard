import { DurableObject } from "cloudflare:workers";
import { generateKey } from "./auth";
import {
  isObj,
  MAX_TOPICS,
  mergeSettings,
  normalizeSettings,
  stripSecrets,
  validateOverrideList,
  validateRuleList,
  validateTopic,
  validateTopicList,
  ValidationError,
  defaultSettings,
} from "./config";
import type {
  GuardEvent,
  KeyIdentity,
  Override,
  Role,
  Rule,
  Settings,
  TenantConfigSnapshot,
  Topic,
  UsageReport,
} from "./types";

const EVENT_RETENTION = 2000;
const AUDIT_RETENTION = 5000;
const VERSION_RETENTION = 100;
const METRIC_RETENTION_HOURS = 24 * 90;
const KEY_TOUCH_INTERVAL_MS = 60_000;
const MAX_EVALS = 500;
const LATENCY_BUCKETS = [100, 250, 500, 1000, 2000, 4000, 8000, Infinity];

export interface KeyInfo {
  id: string;
  role: Role;
  name: string;
  /** First characters of the key, for identification in UIs. */
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  /** Epoch ms after which the key is rejected; null = never expires. */
  expiresAt: number | null;
}

export interface AuditEntry {
  id: number;
  ts: number;
  actor: string;
  action: string;
  target: string;
  detail: string;
}

export interface VersionInfo {
  version: number;
  ts: number;
  actor: string;
  summary: string;
}

export interface PolicyDoc {
  settings: Settings;
  topics: Topic[];
  rules: Rule[];
  overrides: Override[];
}

export interface EvalCase {
  text: string;
  direction: "prompt" | "response";
  /** Expected decision. */
  expect: "block" | "flag" | "allow";
  /** Topic labels / Llama Guard codes / rule ids expected among the reasons (optional). */
  reasons?: string[];
  promptContext?: string;
  note?: string;
}

export interface Authorized {
  cfg: TenantConfigSnapshot;
  key: KeyIdentity;
  throttle: { code: "tenant_rate_limited" | "key_rate_limited"; retryAfter: number } | null;
  budgetExceeded: boolean;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string; status: number };
const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = (error: string, status = 400): Result<never> => ({ ok: false, error, status });

async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
const hourOf = (ms: number) => Math.floor(ms / 3_600_000);

function guarded<T>(fn: () => T): Result<T> {
  try {
    return ok(fn());
  } catch (e) {
    if (e instanceof ValidationError) return fail(e.message);
    throw e;
  }
}

/** Shallow description of what changed between two settings objects (secrets masked). */
function settingsDiff(a: Settings, b: Settings): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  const sa = stripSecrets(a) as unknown as Record<string, unknown>;
  const sb = stripSecrets(b) as unknown as Record<string, unknown>;
  for (const k of new Set([...Object.keys(sa), ...Object.keys(sb)])) {
    if (JSON.stringify(sa[k]) !== JSON.stringify(sb[k])) out[k] = { from: sa[k], to: sb[k] };
  }
  if (a.gatewayToken !== b.gatewayToken) out.gatewayToken = { from: "***", to: b.gatewayToken ? "*** (changed)" : "(cleared)" };
  if (a.export.secret !== b.export.secret) out["export.secret"] = { from: "***", to: b.export.secret ? "*** (changed)" : "(cleared)" };
  return out;
}

/**
 * One instance per tenant. Holds topics, settings, rules, overrides, API keys, the event log,
 * audit log, policy versions, metrics and the evaluation set, all in SQLite. Config edits are
 * strongly consistent: the next request after a write sees the new policy.
 */
export class TenantConfig extends DurableObject<Env> {
  private sql: SqlStorage;
  private snapshot: TenantConfigSnapshot | null = null;
  private keyTouched = new Map<string, number>();
  private windows = new Map<string, { start: number; count: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
  }

  private migrate(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS topics (label TEXT PRIMARY KEY, position INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS keys (
        id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL, name TEXT NOT NULL,
        prefix TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, action TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS versions (version INTEGER PRIMARY KEY, ts INTEGER NOT NULL, actor TEXT NOT NULL, summary TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS metrics (
        hour INTEGER NOT NULL, direction TEXT NOT NULL, action TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, would_block INTEGER NOT NULL DEFAULT 0,
        latency_sum INTEGER NOT NULL DEFAULT 0, buckets TEXT NOT NULL DEFAULT '[0,0,0,0,0,0,0,0]',
        PRIMARY KEY (hour, direction, action)
      );
      CREATE TABLE IF NOT EXISTS metric_reasons (hour INTEGER NOT NULL, reason TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (hour, reason));
      CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, requests INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0, throttled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS evals (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
    `);
    const keyCols = this.sql.exec<{ name: string }>("PRAGMA table_info(keys)").toArray().map((c) => c.name);
    if (!keyCols.includes("expires_at")) this.sql.exec("ALTER TABLE keys ADD COLUMN expires_at INTEGER");
  }

  // ---------- internals ----------

  private meta(k: string): string | null {
    const row = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0];
    return row ? row.v : null;
  }

  private setMeta(k: string, v: string): void {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  }

  private settings(): Settings {
    const raw = this.meta("settings");
    return normalizeSettings(raw ? (JSON.parse(raw) as Partial<Settings>) : null);
  }

  private topicsList(): Topic[] {
    return this.sql
      .exec<{ data: string }>("SELECT data FROM topics ORDER BY position, label")
      .toArray()
      .map((r) => {
        const t = JSON.parse(r.data) as Topic;
        return { ...t, monitor: t.monitor === true };
      });
  }

  private rules(): Rule[] {
    const raw = this.meta("rules");
    return raw ? (JSON.parse(raw) as Rule[]) : [];
  }

  private overrides(): Override[] {
    const raw = this.meta("overrides");
    return raw ? (JSON.parse(raw) as Override[]) : [];
  }

  private writeTopics(topics: Topic[]): void {
    this.sql.exec("DELETE FROM topics");
    topics.forEach((t, i) => this.sql.exec("INSERT INTO topics (label, position, data) VALUES (?, ?, ?)", t.label, i, JSON.stringify(t)));
  }

  private requireInit(): string {
    const id = this.meta("tenant_id");
    if (!id) throw new ValidationError("tenant_not_found");
    return id;
  }

  private audit(actor: string, action: string, target: string, detail: unknown = {}): void {
    this.sql.exec(
      "INSERT INTO audit (ts, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)",
      Date.now(),
      actor.slice(0, 200),
      action,
      target.slice(0, 200),
      JSON.stringify(detail).slice(0, 20_000),
    );
    this.sql.exec("DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - ?", AUDIT_RETENTION);
  }

  /** Increment the policy version and store a restorable snapshot (secrets stripped). */
  private bump(actor: string, summary: string): number {
    const v = Number(this.meta("version") ?? "0") + 1;
    this.setMeta("version", String(v));
    this.snapshot = null;
    const doc: PolicyDoc = { settings: stripSecrets(this.settings()), topics: this.topicsList(), rules: this.rules(), overrides: this.overrides() };
    this.sql.exec(
      "INSERT OR REPLACE INTO versions (version, ts, actor, summary, data) VALUES (?, ?, ?, ?, ?)",
      v,
      Date.now(),
      actor.slice(0, 200),
      summary.slice(0, 300),
      JSON.stringify(doc),
    );
    this.sql.exec("DELETE FROM versions WHERE version <= ?", v - VERSION_RETENTION);
    return v;
  }

  // ---------- lifecycle ----------

  async initialize(tenantId: string, name: string, gatewayId: string, actor = "platform"): Promise<Result<{ adminKey: string; proxyKey: string }>> {
    if (this.meta("tenant_id")) return fail("tenant_exists", 409);
    const settings = defaultSettings(name);
    settings.gatewayId = gatewayId;
    this.ctx.storage.transactionSync(() => {
      this.setMeta("tenant_id", tenantId);
      this.setMeta("created_at", String(Date.now()));
      this.setMeta("settings", JSON.stringify(settings));
      this.setMeta("version", "0");
      this.bump(actor, "tenant created");
      this.audit(actor, "tenant.create", tenantId, { name, gatewayId });
    });
    this.snapshot = null;
    const adminKey = await this.insertKey(tenantId, "admin", "initial admin key");
    const proxyKey = await this.insertKey(tenantId, "proxy", "initial proxy key");
    return ok({ adminKey: adminKey.key, proxyKey: proxyKey.key });
  }

  async exists(): Promise<boolean> {
    return this.meta("tenant_id") !== null;
  }

  async destroy(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.snapshot = null;
    this.keyTouched.clear();
    this.windows.clear();
    // The instance may stay alive; recreate empty tables so later calls see "not found", not SQL errors.
    this.migrate();
  }

  // ---------- auth ----------

  private keyRow(keyHash: string): (KeyIdentity & { hash?: string }) | null {
    const row = this.sql
      .exec<{ id: string; role: Role; name: string; expires_at: number | null }>("SELECT id, role, name, expires_at FROM keys WHERE hash = ?", keyHash)
      .toArray()[0];
    if (!row || (row.expires_at !== null && row.expires_at <= Date.now())) return null;
    return { id: row.id, role: row.role, name: row.name };
  }

  /** Returns the key identity for a hash, or null. Touches last_used_at at most once a minute. */
  async authenticateKey(keyHash: string): Promise<KeyIdentity | null> {
    const row = this.keyRow(keyHash);
    if (!row) return null;
    const now = Date.now();
    if (now - (this.keyTouched.get(row.id) ?? 0) > KEY_TOUCH_INTERVAL_MS) {
      this.keyTouched.set(row.id, now);
      this.sql.exec("UPDATE keys SET last_used_at = ? WHERE id = ?", now, row.id);
    }
    return row;
  }

  async authenticate(keyHash: string): Promise<Role | null> {
    return (await this.authenticateKey(keyHash))?.role ?? null;
  }

  /** Count one request in a fixed one-minute window; returns seconds to wait when over the limit. */
  private hit(scope: string, limit: number, now: number): number {
    if (limit <= 0) return 0;
    const start = Math.floor(now / 60_000) * 60_000;
    const w = this.windows.get(scope);
    if (!w || w.start !== start) {
      this.windows.set(scope, { start, count: 1 });
      return 0;
    }
    w.count++;
    return w.count > limit ? Math.ceil((start + 60_000 - now) / 1000) : 0;
  }

  private budgetExceeded(s: Settings): boolean {
    if (s.limits.dailyClassifierCalls <= 0) return false;
    const row = this.sql.exec<{ calls: number }>("SELECT calls FROM usage WHERE day = ?", utcDay()).toArray()[0];
    return (row?.calls ?? 0) >= s.limits.dailyClassifierCalls;
  }

  /** Hot path for the proxy: authenticate, rate-limit and fetch config in a single round trip. */
  async authorizeProxy(keyHash: string): Promise<Authorized | null> {
    const key = await this.authenticateKey(keyHash);
    if (!key) return null; // admin keys may also call the proxy (handy for testing)
    const cfg = await this.getSnapshot();
    const now = Date.now();
    let throttle: Authorized["throttle"] = null;
    const t = this.hit("tenant", cfg.settings.limits.requestsPerMinute, now);
    if (t) throttle = { code: "tenant_rate_limited", retryAfter: t };
    else {
      const k = this.hit(`key:${key.id}`, cfg.settings.limits.keyRequestsPerMinute, now);
      if (k) throttle = { code: "key_rate_limited", retryAfter: k };
    }
    if (throttle) {
      this.sql.exec(
        "INSERT INTO usage (day, throttled) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET throttled = throttled + 1",
        utcDay(now),
      );
      if (cfg.settings.alerts.onRateLimit) this.ctx.waitUntil(this.alert("rate_limit", `${throttle.code} (key "${key.name}")`, {}));
    }
    return { cfg, key, throttle, budgetExceeded: this.budgetExceeded(cfg.settings) };
  }

  // ---------- config ----------

  async getSnapshot(): Promise<TenantConfigSnapshot> {
    if (this.snapshot) return this.snapshot;
    const tenantId = this.requireInit();
    this.snapshot = {
      tenantId,
      version: Number(this.meta("version") ?? "1"),
      settings: this.settings(),
      topics: this.topicsList(),
      rules: this.rules(),
      overrides: this.overrides(),
    };
    return this.snapshot;
  }

  async updateSettings(patch: unknown, actor = "unknown"): Promise<Result<Settings>> {
    this.requireInit();
    return guarded(() => {
      const before = this.settings();
      const next = mergeSettings(before, patch);
      const diff = settingsDiff(before, next);
      if (!Object.keys(diff).length) return next;
      this.ctx.storage.transactionSync(() => {
        this.setMeta("settings", JSON.stringify(next));
        this.bump(actor, `settings: ${Object.keys(diff).join(", ")}`);
        this.audit(actor, "settings.update", "settings", diff);
      });
      return next;
    });
  }

  async replaceTopics(input: unknown, actor = "unknown"): Promise<Result<Topic[]>> {
    this.requireInit();
    return guarded(() => {
      const topics = validateTopicList(input);
      const before = this.topicsList().map((t) => t.label);
      this.ctx.storage.transactionSync(() => {
        this.writeTopics(topics);
        this.bump(actor, `topics replaced (${topics.length})`);
        this.audit(actor, "topics.replace", "topics", { before, after: topics.map((t) => t.label) });
      });
      return topics;
    });
  }

  async createTopic(input: unknown, actor = "unknown"): Promise<Result<Topic>> {
    this.requireInit();
    try {
      const topic = validateTopic(input);
      const topics = this.topicsList();
      if (topics.some((t) => t.label === topic.label)) return fail(`topic ${topic.label} already exists`, 409);
      if (topics.length >= MAX_TOPICS) return fail(`at most ${MAX_TOPICS} topics are allowed`);
      this.ctx.storage.transactionSync(() => {
        this.writeTopics([...topics, topic]);
        this.bump(actor, `topic ${topic.label} created`);
        this.audit(actor, "topic.create", topic.label, topic);
      });
      return ok(topic);
    } catch (e) {
      if (e instanceof ValidationError) return fail(e.message);
      throw e;
    }
  }

  async updateTopic(label: string, patch: unknown, actor = "unknown"): Promise<Result<Topic>> {
    this.requireInit();
    const topics = this.topicsList();
    const idx = topics.findIndex((t) => t.label === label);
    if (idx < 0) return fail("topic_not_found", 404);
    return guarded(() => {
      const before = topics[idx]!;
      const next = validateTopic({ ...(patch as object), label }, before);
      topics[idx] = next;
      this.ctx.storage.transactionSync(() => {
        this.writeTopics(topics);
        this.bump(actor, `topic ${label} updated`);
        this.audit(actor, "topic.update", label, { before, after: next });
      });
      return next;
    });
  }

  async deleteTopic(label: string, actor = "unknown"): Promise<Result<true>> {
    this.requireInit();
    const topics = this.topicsList();
    const t = topics.find((x) => x.label === label);
    if (!t) return fail("topic_not_found", 404);
    this.ctx.storage.transactionSync(() => {
      this.writeTopics(topics.filter((x) => x.label !== label));
      this.bump(actor, `topic ${label} deleted`);
      this.audit(actor, "topic.delete", label, t);
    });
    return ok(true);
  }

  async replaceRules(input: unknown, actor = "unknown"): Promise<Result<Rule[]>> {
    this.requireInit();
    return guarded(() => {
      const rules = validateRuleList(input);
      const before = this.rules();
      this.ctx.storage.transactionSync(() => {
        this.setMeta("rules", JSON.stringify(rules));
        this.bump(actor, `rules replaced (${rules.length})`);
        this.audit(actor, "rules.replace", "rules", { before: before.map((r) => r.id), after: rules });
      });
      return rules;
    });
  }

  async replaceOverrides(input: unknown, actor = "unknown"): Promise<Result<Override[]>> {
    this.requireInit();
    return guarded(() => {
      const overrides = validateOverrideList(input);
      const before = this.overrides();
      this.ctx.storage.transactionSync(() => {
        this.setMeta("overrides", JSON.stringify(overrides));
        this.bump(actor, `overrides replaced (${overrides.length})`);
        this.audit(actor, "overrides.replace", "overrides", { before: before.map((o) => o.id), after: overrides });
      });
      return overrides;
    });
  }

  // ---------- versions, import / export ----------

  async listVersions(limit = 50): Promise<VersionInfo[]> {
    this.requireInit();
    return this.sql
      .exec<{ version: number; ts: number; actor: string; summary: string }>(
        "SELECT version, ts, actor, summary FROM versions ORDER BY version DESC LIMIT ?",
        Math.min(Math.max(1, limit), VERSION_RETENTION),
      )
      .toArray();
  }

  async getVersion(version: number): Promise<(VersionInfo & { policy: PolicyDoc }) | null> {
    this.requireInit();
    const row = this.sql
      .exec<{ version: number; ts: number; actor: string; summary: string; data: string }>("SELECT * FROM versions WHERE version = ?", version)
      .toArray()[0];
    return row ? { version: row.version, ts: row.ts, actor: row.actor, summary: row.summary, policy: JSON.parse(row.data) as PolicyDoc } : null;
  }

  /** Validate and apply a whole policy document atomically. Secrets on the tenant are preserved. */
  private applyDoc(doc: unknown, actor: string, action: string, summary: string): Result<PolicyDoc> {
    if (!isObj(doc)) return fail("policy must be an object");
    return guarded(() => {
      const cur = this.settings();
      const s = isObj(doc.settings) ? { ...doc.settings } : {};
      // Never import secrets or masked flags; keep the tenant's own.
      for (const k of ["gatewayToken", "gatewayTokenSet"]) delete (s as Record<string, unknown>)[k];
      if (isObj(s.export)) {
        const { secret: _s, secretSet: _ss, ...rest } = s.export as Record<string, unknown>;
        s.export = rest;
      }
      const settings = mergeSettings(cur, s);
      const topics = doc.topics !== undefined ? validateTopicList(doc.topics) : this.topicsList();
      const rules = doc.rules !== undefined ? validateRuleList(doc.rules) : this.rules();
      const overrides = doc.overrides !== undefined ? validateOverrideList(doc.overrides) : this.overrides();
      const evals = doc.evals !== undefined ? validateEvals(doc.evals) : null;
      this.ctx.storage.transactionSync(() => {
        this.setMeta("settings", JSON.stringify(settings));
        this.writeTopics(topics);
        this.setMeta("rules", JSON.stringify(rules));
        this.setMeta("overrides", JSON.stringify(overrides));
        if (evals) this.writeEvals(evals);
        const v = this.bump(actor, summary);
        this.audit(actor, action, `v${v}`, { settings: settingsDiff(cur, settings), topics: topics.length, rules: rules.length, overrides: overrides.length });
      });
      return { settings: stripSecrets(settings), topics, rules, overrides };
    });
  }

  async rollback(version: number, actor = "unknown"): Promise<Result<{ version: number }>> {
    this.requireInit();
    const v = await this.getVersion(version);
    if (!v) return fail("version_not_found", 404);
    const r = this.applyDoc(v.policy, actor, "policy.rollback", `rollback to v${version}`);
    return r.ok ? ok({ version: Number(this.meta("version")) }) : r;
  }

  async importPolicy(doc: unknown, actor = "unknown"): Promise<Result<PolicyDoc>> {
    this.requireInit();
    return this.applyDoc(doc, actor, "policy.import", "policy imported");
  }

  async exportPolicy(): Promise<Record<string, unknown>> {
    const tenantId = this.requireInit();
    const s = stripSecrets(this.settings());
    const { gatewayToken: _g, ...settings } = s;
    const { secret: _x, ...exp } = settings.export;
    return {
      format: "topic-guard/v1",
      tenantId,
      version: Number(this.meta("version")),
      exportedAt: new Date().toISOString(),
      settings: { ...settings, export: exp },
      topics: this.topicsList(),
      rules: this.rules(),
      overrides: this.overrides(),
      evals: this.evalList(),
    };
  }

  // ---------- keys ----------

  private async insertKey(tenantId: string, role: Role, name: string, expiresAt: number | null = null): Promise<{ info: KeyInfo; key: string }> {
    const key = generateKey(tenantId);
    const info: KeyInfo = {
      id: crypto.randomUUID(),
      role,
      name,
      prefix: key.slice(0, tenantId.length + 9),
      createdAt: Date.now(),
      lastUsedAt: null,
      expiresAt,
    };
    this.sql.exec(
      "INSERT INTO keys (id, hash, role, name, prefix, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      info.id,
      await sha256(key),
      role,
      name,
      info.prefix,
      info.createdAt,
      expiresAt,
    );
    return { info, key };
  }

  async createKey(role: unknown, name: unknown, actor = "unknown", expiresInDays?: unknown): Promise<Result<{ info: KeyInfo; key: string }>> {
    const tenantId = this.requireInit();
    if (role !== "admin" && role !== "proxy") return fail("role must be admin or proxy");
    let expiresAt: number | null = null;
    if (expiresInDays !== undefined && expiresInDays !== null && expiresInDays !== "" && expiresInDays !== 0) {
      const d = Number(expiresInDays);
      if (!Number.isInteger(d) || d < 1 || d > 3650) return fail("expiresInDays must be an integer 1-3650");
      expiresAt = Date.now() + d * 86_400_000;
    }
    const n = typeof name === "string" && name.trim() ? name.trim().slice(0, 100) : `${role} key`;
    const count = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM keys").one().c;
    if (count >= 50) return fail("at most 50 keys per tenant");
    const created = await this.insertKey(tenantId, role, n, expiresAt);
    this.audit(actor, "key.create", created.info.id, { role, name: n, prefix: created.info.prefix, expiresAt });
    return ok(created);
  }

  async listKeys(): Promise<KeyInfo[]> {
    this.requireInit();
    return this.sql
      .exec<{ id: string; role: Role; name: string; prefix: string; created_at: number; last_used_at: number | null; expires_at: number | null }>(
        "SELECT id, role, name, prefix, created_at, last_used_at, expires_at FROM keys ORDER BY created_at",
      )
      .toArray()
      .map((r) => ({ id: r.id, role: r.role, name: r.name, prefix: r.prefix, createdAt: r.created_at, lastUsedAt: r.last_used_at, expiresAt: r.expires_at }));
  }

  async revokeKey(id: string, actor = "unknown"): Promise<Result<true>> {
    this.requireInit();
    const row = this.sql.exec<{ role: Role; name: string; prefix: string }>("SELECT role, name, prefix FROM keys WHERE id = ?", id).toArray()[0];
    if (!row) return fail("key_not_found", 404);
    if (row.role === "admin") {
      // Only unexpired admin keys count: an expired one can't administer the tenant anyway.
      const admins = this.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM keys WHERE role = 'admin' AND id != ? AND (expires_at IS NULL OR expires_at > ?)", id, Date.now())
        .one().c;
      if (admins < 1) return fail("cannot revoke the last admin key", 409);
    }
    this.sql.exec("DELETE FROM keys WHERE id = ?", id);
    this.audit(actor, "key.revoke", id, row);
    return ok(true);
  }

  async isAdminEmail(email: string): Promise<boolean> {
    if (!this.meta("tenant_id")) return false;
    return this.settings().adminEmails.includes(email.toLowerCase());
  }

  // ---------- events, metrics, usage ----------

  /** Persist events and usage after a request: event log, hourly metrics, daily budget, alerts, export. */
  async record(events: GuardEvent[], usage?: UsageReport): Promise<void> {
    if (!this.meta("tenant_id")) return;
    const s = this.settings();
    for (const e of events) this.sql.exec("INSERT INTO events (ts, action, data) VALUES (?, ?, ?)", e.ts, e.action, JSON.stringify(e));
    if (events.length) this.sql.exec("DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - ?", EVENT_RETENTION);
    if (s.export.workersLogs) for (const e of events) console.log(JSON.stringify({ type: "topic_guard_event", tenant: this.meta("tenant_id"), ...e, snippet: undefined }));

    if (usage) {
      const now = Date.now();
      const hour = hourOf(now);
      this.sql.exec(
        "INSERT INTO usage (day, requests, calls) VALUES (?, 1, ?) ON CONFLICT(day) DO UPDATE SET requests = requests + 1, calls = calls + excluded.calls",
        utcDay(now),
        usage.calls,
      );
      for (const c of usage.checks) {
        const row = this.sql
          .exec<{ buckets: string }>("SELECT buckets FROM metrics WHERE hour = ? AND direction = ? AND action = ?", hour, c.direction, c.action)
          .toArray()[0];
        const buckets = row ? (JSON.parse(row.buckets) as number[]) : [0, 0, 0, 0, 0, 0, 0, 0];
        buckets[LATENCY_BUCKETS.findIndex((b) => c.latencyMs < b)]!++;
        this.sql.exec(
          `INSERT INTO metrics (hour, direction, action, count, failed, would_block, latency_sum, buckets) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
           ON CONFLICT(hour, direction, action) DO UPDATE SET count = count + 1, failed = failed + excluded.failed,
             would_block = would_block + excluded.would_block, latency_sum = latency_sum + excluded.latency_sum, buckets = excluded.buckets`,
          hour,
          c.direction,
          c.action,
          c.failed ? 1 : 0,
          c.wouldBlock ? 1 : 0,
          Math.round(c.latencyMs),
          JSON.stringify(buckets),
        );
        for (const r of c.reasons)
          this.sql.exec(
            "INSERT INTO metric_reasons (hour, reason, count) VALUES (?, ?, 1) ON CONFLICT(hour, reason) DO UPDATE SET count = count + 1",
            hour,
            r.slice(0, 60),
          );
      }
      if (hour % 24 === 0) {
        this.sql.exec("DELETE FROM metrics WHERE hour < ?", hour - METRIC_RETENTION_HOURS);
        this.sql.exec("DELETE FROM metric_reasons WHERE hour < ?", hour - METRIC_RETENTION_HOURS);
      }
    }

    // Alerts
    const blocked = events.filter((e) => e.action === "block");
    const failOpen = events.filter((e) => e.errors.length && e.action !== "block");
    const alerts: Promise<void>[] = [];
    if (s.alerts.onBlock && blocked.length)
      alerts.push(this.alert("block", `blocked ${blocked[0]!.direction}: ${blocked[0]!.reasons.map((r) => r.id).join(", ") || "classifier unavailable"}`, { requestId: blocked[0]!.requestId }));
    if (s.alerts.onFailOpen && failOpen.length)
      alerts.push(this.alert("fail_open", `classifier failure (fail-open): ${failOpen[0]!.errors.join("; ").slice(0, 200)}`, { requestId: failOpen[0]!.requestId }));
    await Promise.all(alerts);

    // Export
    if (events.length && s.export.webhookUrl && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 2000);
  }

  /** Backwards-compatible alias. */
  async logEvents(events: GuardEvent[]): Promise<void> {
    return this.record(events);
  }

  private async alert(kind: string, message: string, extra: Record<string, unknown>): Promise<void> {
    const s = this.settings();
    if (!s.alerts.webhookUrl) return;
    const now = Date.now();
    const last = Number(this.meta(`alert_last_${kind}`) ?? "0");
    const suppressedKey = `alert_suppressed_${kind}`;
    if (now - last < s.alerts.minIntervalSeconds * 1000) {
      this.setMeta(suppressedKey, String(Number(this.meta(suppressedKey) ?? "0") + 1));
      return;
    }
    const suppressed = Number(this.meta(suppressedKey) ?? "0");
    this.setMeta(`alert_last_${kind}`, String(now));
    this.setMeta(suppressedKey, "0");
    const tenant = this.meta("tenant_id");
    const text = `[Topic Guard] ${tenant}: ${message}${suppressed ? ` (+${suppressed} similar since last alert)` : ""}`;
    try {
      const res = await fetch(s.alerts.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, tenant, kind, message, suppressed, ts: new Date(now).toISOString(), ...extra }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) console.error("alert_failed", kind, res.status);
    } catch (e) {
      console.error("alert_failed", kind, e instanceof Error ? e.message : String(e));
    }
  }

  /** Export pending events to the tenant's webhook in signed batches, with backoff on failure. */
  override async alarm(): Promise<void> {
    if (!this.meta("tenant_id")) return;
    const s = this.settings();
    if (!s.export.webhookUrl) return;
    const cursor = Number(this.meta("export_cursor") ?? "0");
    const rows = this.sql.exec<{ id: number; data: string }>("SELECT id, data FROM events WHERE id > ? ORDER BY id LIMIT 500", cursor).toArray();
    if (!rows.length) return;
    const body = JSON.stringify({ tenant: this.meta("tenant_id"), events: rows.map((r) => ({ id: r.id, ...JSON.parse(r.data) })) });
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (s.export.secret) headers["x-topic-guard-signature"] = `sha256=${await hmacHex(s.export.secret, body)}`;
    let delivered = false;
    try {
      const res = await fetch(s.export.webhookUrl, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) });
      delivered = res.ok;
      if (!res.ok) console.error("export_failed", res.status);
    } catch (e) {
      console.error("export_failed", e instanceof Error ? e.message : String(e));
    }
    if (delivered) {
      this.setMeta("export_cursor", String(rows.at(-1)!.id));
      this.setMeta("export_failures", "0");
      this.setMeta("export_last_ok", String(Date.now()));
      if (rows.length === 500) await this.ctx.storage.setAlarm(Date.now() + 1000);
    } else {
      const n = Number(this.meta("export_failures") ?? "0") + 1;
      this.setMeta("export_failures", String(n));
      await this.ctx.storage.setAlarm(Date.now() + Math.min(3_600_000, 10_000 * 2 ** Math.min(n, 9)));
    }
  }

  async exportStatus(): Promise<{ cursor: number; pending: number; failures: number; lastOk: number | null }> {
    this.requireInit();
    const cursor = Number(this.meta("export_cursor") ?? "0");
    return {
      cursor,
      pending: this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM events WHERE id > ?", cursor).one().c,
      failures: Number(this.meta("export_failures") ?? "0"),
      lastOk: this.meta("export_last_ok") ? Number(this.meta("export_last_ok")) : null,
    };
  }

  async listEvents(limit = 100, action?: string): Promise<GuardEvent[]> {
    this.requireInit();
    const n = Math.min(Math.max(1, Math.floor(limit)), 500);
    const rows = action
      ? this.sql.exec<{ data: string }>("SELECT data FROM events WHERE action = ? ORDER BY id DESC LIMIT ?", action, n)
      : this.sql.exec<{ data: string }>("SELECT data FROM events ORDER BY id DESC LIMIT ?", n);
    return rows.toArray().map((r) => JSON.parse(r.data) as GuardEvent);
  }

  /** Counts by action from the metrics table (every check, independent of event logging). */
  async stats(sinceMs: number): Promise<Record<string, number>> {
    this.requireInit();
    const rows = this.sql
      .exec<{ action: string; c: number }>("SELECT action, SUM(count) AS c FROM metrics WHERE hour >= ? AND direction = 'prompt' GROUP BY action", hourOf(sinceMs))
      .toArray();
    return Object.fromEntries(rows.map((r) => [r.action, r.c]));
  }

  async metrics(hours: number) {
    this.requireInit();
    const since = hourOf(Date.now()) - hours + 1;
    const rows = this.sql
      .exec<{ hour: number; direction: string; action: string; count: number; failed: number; would_block: number; latency_sum: number; buckets: string }>(
        "SELECT * FROM metrics WHERE hour >= ? ORDER BY hour",
        since,
      )
      .toArray();
    const series = new Map<number, { hour: number; allow: number; flag: number; block: number; failed: number; wouldBlock: number }>();
    for (let h = since; h <= hourOf(Date.now()); h++) series.set(h, { hour: h * 3_600_000, allow: 0, flag: 0, block: 0, failed: 0, wouldBlock: 0 });
    const totals = { prompt: { allow: 0, flag: 0, block: 0 }, response: { allow: 0, flag: 0, block: 0 }, failed: 0, wouldBlock: 0 };
    const buckets = [0, 0, 0, 0, 0, 0, 0, 0];
    let latencySum = 0;
    let count = 0;
    for (const r of rows) {
      const a = r.action as "allow" | "flag" | "block";
      const dir = r.direction as "prompt" | "response";
      if (dir === "prompt") {
        const s = series.get(r.hour);
        if (s) {
          s[a] += r.count;
          s.failed += r.failed;
          s.wouldBlock += r.would_block;
        }
      }
      totals[dir][a] += r.count;
      totals.failed += r.failed;
      totals.wouldBlock += r.would_block;
      latencySum += r.latency_sum;
      count += r.count;
      (JSON.parse(r.buckets) as number[]).forEach((n, i) => (buckets[i]! += n));
    }
    const pct = (p: number) => {
      if (!count) return null;
      let acc = 0;
      for (let i = 0; i < buckets.length; i++) {
        acc += buckets[i]!;
        if (acc >= p * count) return LATENCY_BUCKETS[i] === Infinity ? 8000 : LATENCY_BUCKETS[i]!;
      }
      return null;
    };
    const topReasons = this.sql
      .exec<{ reason: string; c: number }>("SELECT reason, SUM(count) AS c FROM metric_reasons WHERE hour >= ? GROUP BY reason ORDER BY c DESC LIMIT 15", since)
      .toArray()
      .map((r) => ({ reason: r.reason, count: r.c }));
    const today = this.sql.exec<{ requests: number; calls: number; throttled: number }>("SELECT requests, calls, throttled FROM usage WHERE day = ?", utcDay()).toArray()[0];
    const s = this.settings();
    return {
      hours,
      series: [...series.values()],
      totals,
      latency: { avg: count ? Math.round(latencySum / count) : null, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), buckets: LATENCY_BUCKETS.map((b, i) => ({ lt: b === Infinity ? null : b, count: buckets[i] })) },
      topReasons,
      today: { requests: today?.requests ?? 0, classifierCalls: today?.calls ?? 0, throttled: today?.throttled ?? 0, budget: s.limits.dailyClassifierCalls || null },
    };
  }

  // ---------- audit ----------

  async listAudit(limit = 100): Promise<AuditEntry[]> {
    this.requireInit();
    return this.sql
      .exec<{ id: number; ts: number; actor: string; action: string; target: string; detail: string }>(
        "SELECT * FROM audit ORDER BY id DESC LIMIT ?",
        Math.min(Math.max(1, limit), 1000),
      )
      .toArray();
  }

  // ---------- evaluation set ----------

  private evalList(): EvalCase[] {
    return this.sql.exec<{ data: string }>("SELECT data FROM evals ORDER BY id").toArray().map((r) => JSON.parse(r.data) as EvalCase);
  }

  private writeEvals(cases: EvalCase[]): void {
    this.sql.exec("DELETE FROM evals");
    for (const c of cases) this.sql.exec("INSERT INTO evals (data) VALUES (?)", JSON.stringify(c));
  }

  /** lastRun is returned as a JSON string (arbitrary JSON does not survive RPC typing). */
  async getEvals(): Promise<{ cases: EvalCase[]; lastRun: string | null }> {
    this.requireInit();
    return { cases: this.evalList(), lastRun: this.meta("eval_last_run") };
  }

  async replaceEvals(input: unknown, actor = "unknown"): Promise<Result<EvalCase[]>> {
    this.requireInit();
    return guarded(() => {
      const cases = validateEvals(input);
      this.ctx.storage.transactionSync(() => {
        this.writeEvals(cases);
        this.audit(actor, "evals.replace", "evals", { count: cases.length });
      });
      return cases;
    });
  }

  async saveEvalRun(summary: unknown, actor = "unknown"): Promise<void> {
    this.requireInit();
    this.setMeta("eval_last_run", JSON.stringify(summary).slice(0, 200_000));
    this.audit(actor, "evals.run", "evals", isObj(summary) ? { accuracy: summary.accuracy, total: summary.total, version: summary.version } : {});
  }
}

export function validateEvals(input: unknown): EvalCase[] {
  const list = isObj(input) && Array.isArray(input.cases) ? input.cases : input;
  if (!Array.isArray(list)) throw new ValidationError("evals must be an array of cases");
  if (list.length > MAX_EVALS) throw new ValidationError(`at most ${MAX_EVALS} eval cases`);
  return list.map((c, i) => {
    if (!isObj(c)) throw new ValidationError(`case ${i} must be an object`);
    if (typeof c.text !== "string" || !c.text.trim() || c.text.length > 20_000) throw new ValidationError(`case ${i} text must be 1-20000 chars`);
    const expect = c.expect;
    if (expect !== "block" && expect !== "flag" && expect !== "allow") throw new ValidationError(`case ${i} expect must be block, flag or allow`);
    const out: EvalCase = { text: c.text, direction: c.direction === "response" ? "response" : "prompt", expect };
    if (c.reasons !== undefined) {
      if (!Array.isArray(c.reasons) || c.reasons.some((r) => typeof r !== "string")) throw new ValidationError(`case ${i} reasons must be an array of strings`);
      out.reasons = c.reasons.map(String).slice(0, 20);
    }
    if (typeof c.promptContext === "string") out.promptContext = c.promptContext.slice(0, 4000);
    if (typeof c.note === "string") out.note = c.note.slice(0, 200);
    return out;
  });
}

export interface HealthRecord {
  model: string;
  role: "guard" | "judge";
  ok: boolean;
  checkedAt: number;
  lastOkAt: number | null;
  latencyMs: number;
  detail: string;
}

/** Single instance listing tenants (with jurisdiction and Access admins) and model health. */
export class TenantRegistry extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS health (model TEXT NOT NULL, role TEXT NOT NULL, ok INTEGER NOT NULL, checked_at INTEGER NOT NULL, last_ok_at INTEGER, latency_ms INTEGER NOT NULL, detail TEXT NOT NULL, PRIMARY KEY (model, role));
    `);
    for (const col of ["jurisdiction TEXT NOT NULL DEFAULT ''", "admin_emails TEXT NOT NULL DEFAULT '[]'", "models TEXT NOT NULL DEFAULT '{}'"]) {
      try {
        this.sql.exec(`ALTER TABLE tenants ADD COLUMN ${col}`);
      } catch {
        /* column exists */
      }
    }
  }

  async add(id: string, name: string, jurisdiction = ""): Promise<boolean> {
    const existing = this.sql.exec("SELECT id FROM tenants WHERE id = ?", id).toArray();
    if (existing.length) return false;
    this.sql.exec("INSERT INTO tenants (id, name, created_at, jurisdiction) VALUES (?, ?, ?, ?)", id, name, Date.now(), jurisdiction);
    return true;
  }

  async remove(id: string): Promise<void> {
    this.sql.exec("DELETE FROM tenants WHERE id = ?", id);
  }

  async jurisdictionOf(id: string): Promise<string | null> {
    const row = this.sql.exec<{ jurisdiction: string }>("SELECT jurisdiction FROM tenants WHERE id = ?", id).toArray()[0];
    return row ? row.jurisdiction : null;
  }

  async setTenantInfo(id: string, info: { name?: string; adminEmails?: string[]; models?: { guard: string; judge: string } }): Promise<void> {
    if (info.name !== undefined) this.sql.exec("UPDATE tenants SET name = ? WHERE id = ?", info.name, id);
    if (info.adminEmails) this.sql.exec("UPDATE tenants SET admin_emails = ? WHERE id = ?", JSON.stringify(info.adminEmails), id);
    if (info.models) this.sql.exec("UPDATE tenants SET models = ? WHERE id = ?", JSON.stringify(info.models), id);
  }

  async tenantsForEmail(email: string): Promise<string[]> {
    const e = email.toLowerCase();
    return this.sql
      .exec<{ id: string; admin_emails: string }>("SELECT id, admin_emails FROM tenants ORDER BY id")
      .toArray()
      .filter((r) => (JSON.parse(r.admin_emails) as string[]).includes(e))
      .map((r) => r.id);
  }

  /** Distinct tenant-specific models, for the scheduled health check. */
  async tenantModels(): Promise<{ guard: string[]; judge: string[] }> {
    const guard = new Set<string>();
    const judge = new Set<string>();
    for (const r of this.sql.exec<{ models: string }>("SELECT models FROM tenants").toArray()) {
      const m = JSON.parse(r.models) as { guard?: string; judge?: string };
      if (m.guard) guard.add(m.guard);
      if (m.judge) judge.add(m.judge);
    }
    return { guard: [...guard], judge: [...judge] };
  }

  /** Store a health result; returns the previous ok state (null if never checked). */
  async recordHealth(h: Omit<HealthRecord, "lastOkAt">): Promise<boolean | null> {
    const prev = this.sql.exec<{ ok: number; last_ok_at: number | null }>("SELECT ok, last_ok_at FROM health WHERE model = ? AND role = ?", h.model, h.role).toArray()[0];
    this.sql.exec(
      "INSERT OR REPLACE INTO health (model, role, ok, checked_at, last_ok_at, latency_ms, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
      h.model,
      h.role,
      h.ok ? 1 : 0,
      h.checkedAt,
      h.ok ? h.checkedAt : (prev?.last_ok_at ?? null),
      h.latencyMs,
      h.detail.slice(0, 500),
    );
    return prev ? prev.ok === 1 : null;
  }

  async health(): Promise<HealthRecord[]> {
    return this.sql
      .exec<{ model: string; role: "guard" | "judge"; ok: number; checked_at: number; last_ok_at: number | null; latency_ms: number; detail: string }>(
        "SELECT * FROM health ORDER BY role, model",
      )
      .toArray()
      .map((r) => ({ model: r.model, role: r.role, ok: r.ok === 1, checkedAt: r.checked_at, lastOkAt: r.last_ok_at, latencyMs: r.latency_ms, detail: r.detail }));
  }

  async list(): Promise<{ id: string; name: string; createdAt: number; jurisdiction: string }[]> {
    return this.sql
      .exec<{ id: string; name: string; created_at: number; jurisdiction: string }>("SELECT id, name, created_at, jurisdiction FROM tenants ORDER BY id")
      .toArray()
      .map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, jurisdiction: r.jurisdiction }));
  }
}
