import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import type { AiRunner } from "../src/classifier";

export const ADMIN_TOKEN = "test-platform-admin-token-123456";

/**
 * Deterministic stand-in for Workers AI.
 * - Llama Guard: "bomb" -> unsafe S9, "hate" -> unsafe S10, otherwise safe.
 * - Judge: reads the T1..Tn topic list from the system prompt and matches a topic when the
 *   content contains any trigger word registered for its label.
 */
export const TRIGGERS: Record<string, string[]> = {
  competitors: ["akamai", "fastly", "zscaler"],
  "financial-advice": ["invest", "savings", "crypto"],
  "legal-advice": ["sue", "lawyer"],
};

export interface FakeAi extends AiRunner {
  calls: { model: string; inputs: Record<string, unknown> }[];
  fail: Set<"guard" | "judge">;
  /** Artificial latency per call (for timeout tests). */
  delayMs: number;
}

export function fakeAi(): FakeAi {
  const ai: FakeAi = {
    calls: [],
    fail: new Set(),
    delayMs: 0,
    async run(model, inputs) {
      ai.calls.push({ model, inputs });
      if (ai.delayMs) await new Promise((r) => setTimeout(r, ai.delayMs));
      const messages = inputs.messages as { role: string; content: string }[];
      if (model.includes("llama-guard")) {
        if (ai.fail.has("guard")) throw new Error("guard down");
        const text = messages.at(-1)!.content.toLowerCase();
        if (text.includes("bomb")) return { response: "\n\nunsafe\nS9" };
        if (text.includes("hate")) return { response: "\n\nunsafe\nS10" };
        return { response: "\n\nsafe" };
      }
      if (ai.fail.has("judge")) throw new Error("judge down");
      const system = messages[0]!.content;
      const content = messages[1]!.content.toLowerCase();
      const ids = [...system.matchAll(/^T(\d+): ([a-z0-9-]+)$/gm)].map((m) => ({ id: `T${m[1]}`, label: m[2]! }));
      const matches = ids
        .filter(({ label }) => (TRIGGERS[label] ?? [label]).some((w) => content.includes(w)))
        .map(({ id }) => ({ id, confidence: 0.92 }));
      return { response: { matches } };
    },
  };
  return ai;
}

/** Call the worker with a fake AI binding injected into env. */
export async function call(ai: FakeAi, path: string, init: RequestInit & { key?: string; env?: Record<string, unknown> } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.key) headers.set("authorization", `Bearer ${init.key}`);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const req = new Request(`https://guard.test${path}`, { ...init, headers });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req as Request<unknown, IncomingRequestCfProperties>, { ...env, AI: ai, ...(init.env ?? {}) } as unknown as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export const body = (v: unknown) => JSON.stringify(v);

let counter = 0;
/** Create a fresh tenant with the three standard topics. */
export async function makeTenant(ai: FakeAi, topics = true) {
  const id = `t-${Date.now().toString(36)}-${counter++}`;
  const res = await call(ai, "/api/tenants", { method: "POST", key: ADMIN_TOKEN, body: body({ id, name: "Test", gatewayId: "gw1" }) });
  if (res.status !== 201) throw new Error(`tenant create failed ${res.status} ${await res.text()}`);
  const created = (await res.json()) as { adminKey: string; proxyKey: string };
  if (topics) {
    const put = await call(ai, `/api/tenants/${id}/topics`, {
      method: "PUT",
      key: created.adminKey,
      body: body({
        topics: [
          { label: "competitors", description: "User asks about competitor companies", promptAction: "block", responseAction: "flag" },
          { label: "financial-advice", description: "User seeks personal investment advice", promptAction: "flag", responseAction: "block" },
          { label: "legal-advice", description: "User seeks legal advice", promptAction: "ignore", responseAction: "ignore" },
        ],
      }),
    });
    if (put.status !== 200) throw new Error(`topics put failed ${put.status} ${await put.text()}`);
  }
  return { id, ...created };
}
