import { DurableObject } from "cloudflare:workers";
import { generateKey } from "./auth";
import { defaultSettings, mergeSettings, validateTopic, validateTopicList, ValidationError, MAX_TOPICS } from "./config";
import type { GuardEvent, Role, Settings, TenantConfigSnapshot, Topic } from "./types";

const EVENT_RETENTION = 2000;
const KEY_TOUCH_INTERVAL_MS = 60_000;

export interface KeyInfo {
  id: string;
  role: Role;
  name: string;
  /** First characters of the key, for identification in UIs. */
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string; status: number };
const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = (error: string, status = 400): Result<never> => ({ ok: false, error, status });

async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * One instance per tenant (idFromName(tenantId)). Holds topics, settings, API keys and a
 * rolling event log in SQLite. Config edits are strongly consistent: the next request
 * after a write sees the new policy.
 */
export class TenantConfig extends DurableObject<Env> {
  private sql: SqlStorage;
  private snapshot: TenantConfigSnapshot | null = null;
  private keyTouched = new Map<string, number>();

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
    `);
  }

  // ---------- internals ----------

  private meta(k: string): string | null {
    const row = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0];
    return row ? row.v : null;
  }

  private setMeta(k: string, v: string): void {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  }

  private bump(): void {
    const v = Number(this.meta("version") ?? "0") + 1;
    this.setMeta("version", String(v));
    this.snapshot = null;
  }

  private settings(): Settings {
    const raw = this.meta("settings");
    // Merge onto defaults so settings added in later releases get sane values.
    const defaults = defaultSettings();
    if (!raw) return defaults;
    const saved = JSON.parse(raw) as Partial<Settings>;
    return {
      ...defaults,
      ...saved,
      llamaGuard: {
        enabled: saved.llamaGuard?.enabled ?? defaults.llamaGuard.enabled,
        categories: { ...defaults.llamaGuard.categories, ...(saved.llamaGuard?.categories ?? {}) },
      },
      // Tenants created before the judge toggle existed keep the judge on.
      judge: { enabled: saved.judge?.enabled ?? defaults.judge.enabled },
    };
  }

  private topicsList(): Topic[] {
    return this.sql
      .exec<{ data: string }>("SELECT data FROM topics ORDER BY position, label")
      .toArray()
      .map((r) => JSON.parse(r.data) as Topic);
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

  // ---------- lifecycle ----------

  async initialize(tenantId: string, name: string, gatewayId: string): Promise<Result<{ adminKey: string; proxyKey: string }>> {
    if (this.meta("tenant_id")) return fail("tenant_exists", 409);
    const settings = defaultSettings(name);
    settings.gatewayId = gatewayId;
    this.ctx.storage.transactionSync(() => {
      this.setMeta("tenant_id", tenantId);
      this.setMeta("created_at", String(Date.now()));
      this.setMeta("settings", JSON.stringify(settings));
      this.setMeta("version", "1");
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
    await this.ctx.storage.deleteAll();
    this.snapshot = null;
    this.keyTouched.clear();
    // The instance may stay alive; recreate empty tables so later calls see "not found", not SQL errors.
    this.migrate();
  }

  // ---------- auth ----------

  /** Returns the role for a key hash, or null. Touches last_used_at at most once a minute. */
  async authenticate(keyHash: string): Promise<Role | null> {
    const row = this.sql
      .exec<{ id: string; role: Role }>("SELECT id, role FROM keys WHERE hash = ?", keyHash)
      .toArray()[0];
    if (!row) return null;
    const now = Date.now();
    if (now - (this.keyTouched.get(row.id) ?? 0) > KEY_TOUCH_INTERVAL_MS) {
      this.keyTouched.set(row.id, now);
      this.sql.exec("UPDATE keys SET last_used_at = ? WHERE id = ?", now, row.id);
    }
    return row.role;
  }

  /** Hot path for the proxy: authenticate and fetch config in a single round trip. */
  async authorizeProxy(keyHash: string): Promise<TenantConfigSnapshot | null> {
    const role = await this.authenticate(keyHash);
    if (!role) return null; // admin keys may also call the proxy (handy for testing)
    return this.getSnapshot();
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
    };
    return this.snapshot;
  }

  async updateSettings(patch: unknown): Promise<Result<Settings>> {
    this.requireInit();
    try {
      const next = mergeSettings(this.settings(), patch);
      this.setMeta("settings", JSON.stringify(next));
      this.bump();
      return ok(next);
    } catch (e) {
      if (e instanceof ValidationError) return fail(e.message);
      throw e;
    }
  }

  async replaceTopics(input: unknown): Promise<Result<Topic[]>> {
    this.requireInit();
    try {
      const topics = validateTopicList(input);
      this.ctx.storage.transactionSync(() => {
        this.writeTopics(topics);
        this.bump();
      });
      return ok(topics);
    } catch (e) {
      if (e instanceof ValidationError) return fail(e.message);
      throw e;
    }
  }

  async createTopic(input: unknown): Promise<Result<Topic>> {
    this.requireInit();
    try {
      const topic = validateTopic(input);
      const topics = this.topicsList();
      if (topics.some((t) => t.label === topic.label)) return fail(`topic ${topic.label} already exists`, 409);
      if (topics.length >= MAX_TOPICS) return fail(`at most ${MAX_TOPICS} topics are allowed`);
      this.ctx.storage.transactionSync(() => {
        this.writeTopics([...topics, topic]);
        this.bump();
      });
      return ok(topic);
    } catch (e) {
      if (e instanceof ValidationError) return fail(e.message);
      throw e;
    }
  }

  async updateTopic(label: string, patch: unknown): Promise<Result<Topic>> {
    this.requireInit();
    const topics = this.topicsList();
    const idx = topics.findIndex((t) => t.label === label);
    if (idx < 0) return fail("topic_not_found", 404);
    try {
      const next = validateTopic({ ...(patch as object), label }, topics[idx]);
      topics[idx] = next;
      this.ctx.storage.transactionSync(() => {
        this.writeTopics(topics);
        this.bump();
      });
      return ok(next);
    } catch (e) {
      if (e instanceof ValidationError) return fail(e.message);
      throw e;
    }
  }

  async deleteTopic(label: string): Promise<Result<true>> {
    this.requireInit();
    const topics = this.topicsList();
    if (!topics.some((t) => t.label === label)) return fail("topic_not_found", 404);
    this.ctx.storage.transactionSync(() => {
      this.writeTopics(topics.filter((t) => t.label !== label));
      this.bump();
    });
    return ok(true);
  }

  // ---------- keys ----------

  private async insertKey(tenantId: string, role: Role, name: string): Promise<{ info: KeyInfo; key: string }> {
    const key = generateKey(tenantId);
    const info: KeyInfo = {
      id: crypto.randomUUID(),
      role,
      name,
      prefix: key.slice(0, tenantId.length + 9),
      createdAt: Date.now(),
      lastUsedAt: null,
    };
    this.sql.exec(
      "INSERT INTO keys (id, hash, role, name, prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      info.id,
      await sha256(key),
      role,
      name,
      info.prefix,
      info.createdAt,
    );
    return { info, key };
  }

  async createKey(role: unknown, name: unknown): Promise<Result<{ info: KeyInfo; key: string }>> {
    const tenantId = this.requireInit();
    if (role !== "admin" && role !== "proxy") return fail("role must be admin or proxy");
    const n = typeof name === "string" && name.trim() ? name.trim().slice(0, 100) : `${role} key`;
    const count = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM keys").one().c;
    if (count >= 50) return fail("at most 50 keys per tenant");
    return ok(await this.insertKey(tenantId, role, n));
  }

  async listKeys(): Promise<KeyInfo[]> {
    this.requireInit();
    return this.sql
      .exec<{ id: string; role: Role; name: string; prefix: string; created_at: number; last_used_at: number | null }>(
        "SELECT id, role, name, prefix, created_at, last_used_at FROM keys ORDER BY created_at",
      )
      .toArray()
      .map((r) => ({ id: r.id, role: r.role, name: r.name, prefix: r.prefix, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
  }

  async revokeKey(id: string): Promise<Result<true>> {
    this.requireInit();
    const row = this.sql.exec<{ role: Role }>("SELECT role FROM keys WHERE id = ?", id).toArray()[0];
    if (!row) return fail("key_not_found", 404);
    if (row.role === "admin") {
      const admins = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM keys WHERE role = 'admin'").one().c;
      if (admins <= 1) return fail("cannot revoke the last admin key", 409);
    }
    this.sql.exec("DELETE FROM keys WHERE id = ?", id);
    return ok(true);
  }

  // ---------- events ----------

  async logEvents(events: GuardEvent[]): Promise<void> {
    if (!this.meta("tenant_id")) return;
    for (const e of events) this.sql.exec("INSERT INTO events (ts, action, data) VALUES (?, ?, ?)", e.ts, e.action, JSON.stringify(e));
    this.sql.exec("DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - ?", EVENT_RETENTION);
  }

  async listEvents(limit = 100, action?: string): Promise<GuardEvent[]> {
    this.requireInit();
    const n = Math.min(Math.max(1, Math.floor(limit)), 500);
    const rows = action
      ? this.sql.exec<{ data: string }>("SELECT data FROM events WHERE action = ? ORDER BY id DESC LIMIT ?", action, n)
      : this.sql.exec<{ data: string }>("SELECT data FROM events ORDER BY id DESC LIMIT ?", n);
    return rows.toArray().map((r) => JSON.parse(r.data) as GuardEvent);
  }

  async stats(sinceMs: number): Promise<Record<string, number>> {
    this.requireInit();
    const rows = this.sql
      .exec<{ action: string; c: number }>("SELECT action, COUNT(*) AS c FROM events WHERE ts >= ? GROUP BY action", sinceMs)
      .toArray();
    return Object.fromEntries(rows.map((r) => [r.action, r.c]));
  }
}

/** Single instance listing tenants, for platform admins. */
export class TenantRegistry extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL)");
  }

  async add(id: string, name: string): Promise<boolean> {
    const existing = this.sql.exec("SELECT id FROM tenants WHERE id = ?", id).toArray();
    if (existing.length) return false;
    this.sql.exec("INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)", id, name, Date.now());
    return true;
  }

  async remove(id: string): Promise<void> {
    this.sql.exec("DELETE FROM tenants WHERE id = ?", id);
  }

  async list(): Promise<{ id: string; name: string; createdAt: number }[]> {
    return this.sql
      .exec<{ id: string; name: string; created_at: number }>("SELECT id, name, created_at FROM tenants ORDER BY id")
      .toArray()
      .map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at }));
  }
}
