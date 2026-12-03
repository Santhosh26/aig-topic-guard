import { TENANT_RE } from "./config";

export const KEY_PREFIX = "tgk";

/** Keys look like `tgk_<tenantId>_<43-char secret>` so the tenant can be routed without a lookup. */
export function generateKey(tenantId: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${KEY_PREFIX}_${tenantId}_${secret}`;
}

export function parseKey(key: string): { tenantId: string } | null {
  const m = key.match(/^tgk_([a-z0-9-]+)_([A-Za-z0-9_-]{40,})$/);
  if (!m || !TENANT_RE.test(m[1]!)) return null;
  return { tenantId: m[1]! };
}

export async function hashKey(key: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time string comparison (via fixed-length digests). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([hashKey(a), hashKey(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

export function bearer(req: Request): string {
  const h = req.headers.get("authorization") ?? "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
}

/**
 * The guard key for proxy calls. Preferred: `x-guard-key`. As a convenience for SDKs
 * (e.g. OpenAI's apiKey), a `tgk_` bearer token / x-api-key is accepted too and stripped
 * before forwarding (the gateway must then hold provider keys via BYOK).
 */
export function proxyKeyFrom(req: Request): { key: string; via: "x-guard-key" | "authorization" | "x-api-key" } | null {
  const explicit = req.headers.get("x-guard-key")?.trim();
  if (explicit) return { key: explicit, via: "x-guard-key" };
  const b = bearer(req);
  if (b.startsWith(`${KEY_PREFIX}_`)) return { key: b, via: "authorization" };
  const x = req.headers.get("x-api-key")?.trim();
  if (x?.startsWith(`${KEY_PREFIX}_`)) return { key: x, via: "x-api-key" };
  return null;
}
