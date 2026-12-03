/**
 * Cloudflare Access identity for the admin plane. When ACCESS_TEAM_DOMAIN and ACCESS_AUD are
 * configured and an Access application protects /admin/* and /api/*, Access adds a signed JWT
 * (Cf-Access-Jwt-Assertion header / CF_Authorization cookie). We verify it (RS256, audience,
 * issuer, expiry) against the team's public keys and map the email to a role.
 */

export interface AccessIdentity {
  email: string;
  sub: string;
}

type Jwk = JsonWebKey & { kid: string };
let jwksCache: { url: string; keys: Jwk[]; exp: number } | null = null;

function b64urlDecode(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

function cookie(req: Request, name: string): string {
  const h = req.headers.get("cookie") ?? "";
  for (const part of h.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

export function accessToken(req: Request): string {
  return req.headers.get("cf-access-jwt-assertion") ?? cookie(req, "CF_Authorization");
}

async function keys(teamDomain: string, fetcher: typeof fetch, force = false): Promise<Jwk[]> {
  const url = `${teamDomain.replace(/\/$/, "")}/cdn-cgi/access/certs`;
  if (!force && jwksCache && jwksCache.url === url && jwksCache.exp > Date.now()) return jwksCache.keys;
  const res = await fetcher(url);
  if (!res.ok) throw new Error(`access_certs_${res.status}`);
  const body = (await res.json()) as { keys: Jwk[] };
  jwksCache = { url, keys: body.keys, exp: Date.now() + 3_600_000 };
  return body.keys;
}

/** Verify an Access JWT. Returns the identity or null (never throws on bad tokens). */
export async function verifyAccessJwt(
  token: string,
  opts: { teamDomain: string; aud: string; fetcher?: typeof fetch; now?: number },
): Promise<AccessIdentity | null> {
  if (!token || !opts.teamDomain || !opts.aud) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0]!))) as { alg: string; kid: string };
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1]!))) as {
      aud: string | string[];
      email?: string;
      sub: string;
      exp: number;
      nbf?: number;
      iss: string;
    };
    if (header.alg !== "RS256") return null;
    const now = Math.floor((opts.now ?? Date.now()) / 1000);
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(opts.aud)) return null;
    if (payload.exp < now || (payload.nbf && payload.nbf > now + 60)) return null;
    if (payload.iss.replace(/\/$/, "") !== opts.teamDomain.replace(/\/$/, "")) return null;
    const fetcher = opts.fetcher ?? fetch;
    let jwk = (await keys(opts.teamDomain, fetcher)).find((k) => k.kid === header.kid);
    if (!jwk) jwk = (await keys(opts.teamDomain, fetcher, true)).find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      b64urlDecode(parts[2]!),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    if (!valid || !payload.email) return null;
    return { email: payload.email.toLowerCase(), sub: payload.sub };
  } catch {
    return null;
  }
}

/** For tests. */
export function resetAccessCache(): void {
  jwksCache = null;
}
