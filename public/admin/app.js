// Topic Guard admin UI. Vanilla JS, no build step. All user data is rendered via textContent.
"use strict";

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const STORE_KEY = "topic-guard-key";

const state = {
  key: sessionStorage.getItem(STORE_KEY) || "",
  access: false, // signed in through Cloudflare Access (no key)
  me: null,
  tenantId: "",
  config: null,
  categories: {},
  templates: { topics: [], rules: [] },
  editing: null,
  editingRule: null,
  editingOverride: null,
  view: "dashboard",
};

/** Tiny element builder. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
/** SVG element builder (attributes only; the CSP forbids inline styles). */
function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const c of children.flat()) if (c) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const chip = (action, label) => h("span", { class: `chip ${action}` }, label ?? action);
const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString() : "never");
const fmtNum = (n) => (n === null || n === undefined ? "–" : Number(n).toLocaleString());
const parseKv = (str) =>
  Object.fromEntries(
    str
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => {
        const i = p.indexOf("=");
        return i < 0 ? [p, ""] : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
      }),
  );
const kvString = (o) => Object.entries(o || {}).map(([k, v]) => `${k}=${v}`).join(", ");

let toastTimer;
function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = `toast${bad ? " bad" : ""}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3600);
}

async function api(path, opts = {}) {
  const headers = { ...(opts.body !== undefined ? { "content-type": "application/json" } : {}) };
  if (state.key) headers.authorization = `Bearer ${state.key}`;
  const res = await fetch(`/api${path}`, {
    method: opts.method,
    headers,
    credentials: "same-origin",
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !opts.quiet) {
    signOut();
    throw new Error("Your session is no longer valid. Sign in again.");
  }
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  return data;
}
const tpath = (p = "") => `/tenants/${encodeURIComponent(state.tenantId)}${p}`;

async function busy(btn, fn) {
  if (btn) btn.disabled = true;
  try {
    return await fn();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------------- auth ----------------

async function signIn(key) {
  state.key = key;
  const me = await api("/me", { quiet: true });
  if (key) sessionStorage.setItem(STORE_KEY, key);
  state.access = !key;
  state.me = me;
  [state.categories, state.templates] = await Promise.all([api("/categories"), api("/templates")]);
  renderTemplatePicker();
  $("#login").hidden = true;
  $("#app").hidden = false;
  const platform = me.kind === "platform";
  $("#who").textContent = me.email ? `${me.email}${platform ? " (platform)" : ""}` : platform ? "Platform admin" : "Tenant admin";
  $("#logout").hidden = state.access;
  for (const id of ["#nav-tenants", "#nav-health", "#nav-platform"]) $(id).hidden = !platform;
  if (platform) {
    $("#tenant-picker").hidden = false;
    await loadTenants();
  } else if (me.kind === "access") {
    const sel = $("#tenant-select");
    sel.replaceChildren(...me.tenants.map((t) => h("option", { value: t }, t)));
    $("#tenant-picker").hidden = me.tenants.length < 2;
    state.tenantId = me.tenants[0];
    $("#tenant-label").textContent = me.tenants.length < 2 ? state.tenantId : "";
    await loadTenant();
  } else {
    state.tenantId = me.tenantId;
    $("#tenant-label").textContent = me.tenantId;
    await loadTenant();
  }
  show(state.view);
}

function signOut() {
  sessionStorage.removeItem(STORE_KEY);
  state.key = "";
  $("#app").hidden = true;
  $("#login").hidden = false;
  $("#login-key").value = "";
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("#login-error");
  err.hidden = true;
  try {
    await signIn($("#login-key").value.trim());
  } catch (ex) {
    state.key = "";
    err.textContent = ex.message === "unauthorized" ? "That key was not recognised." : ex.message;
    err.hidden = false;
  }
});
$("#logout").addEventListener("click", signOut);

// ---------------- navigation ----------------

const loaders = {
  dashboard: () => loadDashboard(),
  events: () => loadEvents(),
  keys: () => loadKeys(),
  tenants: () => loadTenants(),
  versions: () => loadVersions(),
  audit: () => loadAudit(),
  evals: () => loadEvals(),
  health: () => loadHealth(),
  settings: () => loadExportStatus(),
};
function show(view) {
  state.view = view;
  $$(".sidenav button").forEach((b) => (b.getAttribute("data-view") === view ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current")));
  $$("[data-panel]").forEach((p) => (p.hidden = p.getAttribute("data-panel") !== view));
  if (loaders[view] && (state.tenantId || view === "tenants" || view === "health")) busy(null, loaders[view]);
}
$$(".sidenav button").forEach((b) => b.addEventListener("click", () => show(b.getAttribute("data-view"))));

// ---------------- tenants (platform) ----------------

async function loadTenants() {
  const { tenants } = await api("/tenants");
  const sel = $("#tenant-select");
  sel.replaceChildren(...tenants.map((t) => h("option", { value: t.id }, `${t.name} (${t.id})`)));
  if (!tenants.length) sel.append(h("option", { value: "" }, "No tenants yet"));
  if (!state.tenantId || !tenants.some((t) => t.id === state.tenantId)) state.tenantId = tenants[0]?.id || "";
  sel.value = state.tenantId;
  $("#tenants-body").replaceChildren(
    ...tenants.map((t) =>
      h("tr", {},
        h("td", { class: "mono" }, t.id),
        h("td", {}, t.name),
        h("td", {}, t.jurisdiction ? chip("flag", t.jurisdiction.toUpperCase()) : h("span", { class: "muted" }, "global")),
        h("td", { class: "nowrap" }, fmtTime(t.createdAt)),
        h("td", {}, h("div", { class: "row-actions" },
          h("button", { class: "btn small ghost", type: "button", onclick: () => { state.tenantId = t.id; sel.value = t.id; loadTenant().then(() => show("dashboard")); } }, "Open"),
          h("button", { class: "btn small danger", type: "button", onclick: () => deleteTenant(t.id) }, "Delete"),
        )),
      ),
    ),
  );
  if (state.tenantId && !state.config) await loadTenant();
  else if (!state.tenantId) show("tenants");
}
$("#tenant-select").addEventListener("change", (e) => {
  state.tenantId = e.target.value;
  busy(null, async () => { await loadTenant(); show(state.view); });
});

async function deleteTenant(id) {
  if (!confirm(`Delete tenant ${id}? Its topics, keys and events are erased and its keys stop working immediately.`)) return;
  await busy(null, async () => {
    await api(`/tenants/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (state.tenantId === id) { state.tenantId = ""; state.config = null; }
    toast(`Deleted ${id}`);
    await loadTenants();
  });
}

$("#tenant-form").addEventListener("submit", (e) => {
  e.preventDefault();
  busy(e.submitter, async () => {
    const res = await api("/tenants", {
      method: "POST",
      body: { id: $("#tn-id").value.trim(), name: $("#tn-name").value.trim() || undefined, gatewayId: $("#tn-gw").value.trim(), jurisdiction: $("#tn-jur").value },
    });
    reveal($("#tenant-reveal"), `Tenant ${res.id} created. Copy both keys now; they are not shown again.`, [["Admin key", res.adminKey], ["Proxy key", res.proxyKey]]);
    e.target.reset();
    state.tenantId = res.id;
    state.config = null;
    await loadTenants();
  });
});

function reveal(box, title, pairs) {
  box.replaceChildren(
    h("strong", {}, title),
    ...pairs.map(([label, value]) =>
      h("div", { class: "keyline" },
        h("span", { class: "muted" }, label),
        h("code", {}, value),
        h("button", { class: "btn small", type: "button", onclick: () => navigator.clipboard.writeText(value).then(() => toast(`${label} copied`)) },
          s("svg", { class: "icon", "aria-hidden": "true" }, svgUse("#i-copy")), "Copy"),
      ),
    ),
  );
  box.hidden = false;
}
function svgUse(href) {
  const u = document.createElementNS("http://www.w3.org/2000/svg", "use");
  u.setAttribute("href", href);
  return u;
}

// ---------------- tenant config ----------------

async function loadTenant() {
  if (!state.tenantId) return;
  $("#topics-body").replaceChildren(...[1, 2, 3].map(() => h("tr", { class: "skeleton" }, ...Array.from({ length: 7 }, () => h("td")))));
  state.config = await api(tpath());
  $("#mode-badge").hidden = state.config.settings.mode !== "monitor";
  renderTopics();
  renderLlamaGuard();
  renderRules();
  renderOverrides();
  renderSettings();
}
const reloadAfter = async (msg) => { toast(msg); await loadTenant(); };

// ---------------- dashboard ----------------

async function loadDashboard() {
  const m = await api(tpath(`/metrics?hours=${$("#dash-hours").value}`));
  const p = m.totals.prompt;
  const total = p.allow + p.flag + p.block;
  const r = m.totals.response;
  const card = (value, label, cls = "") => h("div", { class: `card ${cls}` }, h("dd", {}, value), h("dt", {}, label));
  $("#dash-cards").replaceChildren(
    card(fmtNum(total), "prompts checked"),
    card(fmtNum(p.block), "prompts blocked", "block"),
    card(fmtNum(p.flag), "prompts flagged", "flag"),
    card(fmtNum(r.block), "responses blocked", "block"),
    card(fmtNum(m.totals.wouldBlock), "would block (monitor)", "flag"),
    card(fmtNum(m.totals.failed), "classifier failures", m.totals.failed ? "block" : ""),
    card(m.latency.p95 ? `≤${fmtNum(m.latency.p95)} ms` : "–", "p95 latency"),
    card(`${fmtNum(m.today.classifierCalls)}${m.today.budget ? ` / ${fmtNum(m.today.budget)}` : ""}`, "classifier calls today"),
  );
  renderChart(m.series);
  const max = Math.max(1, ...m.topReasons.map((x) => x.count));
  $("#dash-reasons").replaceChildren(
    m.topReasons.length
      ? h("ul", { class: "bars" }, ...m.topReasons.map((x) =>
          h("li", {}, h("span", { class: "mono" }, x.reason), h("meter", { min: 0, max, value: x.count }), h("span", { class: "num" }, fmtNum(x.count)))))
      : h("p", { class: "muted" }, "No matches in this period."),
  );
  $("#dash-latency").replaceChildren(
    h("dl", { class: "kv" },
      h("dt", {}, "Average"), h("dd", {}, m.latency.avg !== null ? `${m.latency.avg} ms` : "–"),
      h("dt", {}, "p50"), h("dd", {}, m.latency.p50 ? `≤${m.latency.p50} ms` : "–"),
      h("dt", {}, "p95"), h("dd", {}, m.latency.p95 ? `≤${m.latency.p95} ms` : "–"),
      h("dt", {}, "p99"), h("dd", {}, m.latency.p99 ? `≤${m.latency.p99} ms` : "–"),
      h("dt", {}, "Requests today"), h("dd", {}, fmtNum(m.today.requests)),
      h("dt", {}, "Rate limited today"), h("dd", {}, fmtNum(m.today.throttled)),
    ),
  );
}
function renderChart(series) {
  const W = 960, H = 210, pad = 34, top = 12;
  const max = Math.max(1, ...series.map((p) => p.allow + p.flag + p.block));
  if (!series.some((p) => p.allow + p.flag + p.block)) {
    $("#dash-chart").replaceChildren(h("p", { class: "muted empty-chart" }, "No proxied traffic in this period."));
    return;
  }
  const bw = (W - pad) / Math.max(series.length, 1);
  const y = (v) => ((H - 20 - top) * v) / max;
  const bars = series.flatMap((p, i) => {
    const x = pad + i * bw + 1;
    let top = H - 20;
    return ["allow", "flag", "block"].map((k) => {
      const hgt = y(p[k]);
      top -= hgt;
      return hgt > 0 ? s("rect", { x, y: top, width: Math.max(1, bw - 2), height: hgt, class: `bar ${k}` }, s("title", {}, `${new Date(p.hour).toLocaleString()}: ${p[k]} ${k}`)) : null;
    });
  });
  const ticks = [...new Set([0, Math.round(max / 2), max])].map((v) => s("text", { x: 0, y: H - 20 - y(v) + 4, class: "tick" }, String(v)));
  const step = Math.max(1, Math.ceil(series.length / 8));
  const labels = series
    .map((p, i) => (i % step === 0 ? s("text", { x: pad + i * bw, y: H - 4, class: "tick" }, new Date(p.hour).toLocaleString([], series.length > 48 ? { month: "short", day: "numeric" } : { hour: "2-digit" })) : null))
    .filter(Boolean);
  $("#dash-chart").replaceChildren(s("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Prompt checks per hour" }, ...ticks, ...bars.filter(Boolean), ...labels));
}
$("#dash-hours").addEventListener("change", () => busy(null, loadDashboard));
$("#dash-refresh").addEventListener("click", (e) => busy(e.currentTarget, loadDashboard));

// ---------------- topics ----------------

function renderJudgeState() {
  const st = state.config.settings;
  const judgeOn = st.judge?.enabled !== false;
  $("#judge-enabled").checked = judgeOn;
  $("#judge-off").hidden = judgeOn;
  $("#all-off").hidden = judgeOn || st.llamaGuard.enabled;
  $("#topics-body").closest(".table-wrap").classList.toggle("dimmed", !judgeOn);
}
$("#judge-enabled").addEventListener("change", (e) => {
  const input = e.currentTarget;
  const enabled = input.checked;
  if (!enabled && !confirm("Turn off the topic judge? Custom topics stop being enforced on the next request.")) {
    input.checked = true;
    return;
  }
  input.disabled = true;
  api(tpath("/settings"), { method: "PATCH", body: { judge: { enabled } } })
    .then(() => reloadAfter(enabled ? "Topic judge enabled" : "Topic judge disabled"))
    .catch((ex) => { input.checked = !enabled; toast(ex.message, true); })
    .finally(() => (input.disabled = false));
});

function renderTemplatePicker() {
  const groups = {};
  for (const t of state.templates.topics) (groups[t.category] ||= []).push(t);
  $("#topic-template").replaceChildren(
    h("option", { value: "" }, "Add from template…"),
    ...Object.entries(groups).map(([cat, items]) => h("optgroup", { label: cat }, ...items.map((t) => h("option", { value: t.label }, t.label)))),
  );
}
$("#topic-template").addEventListener("change", (e) => {
  const t = state.templates.topics.find((x) => x.label === e.target.value);
  e.target.value = "";
  if (!t) return;
  if (state.config.topics.some((x) => x.label === t.label)) return toast(`Topic ${t.label} already exists`, true);
  openTopicForm(null, { ...t, enabled: true, monitor: true });
  if (t.note) toast(t.note);
});

function renderTopics() {
  renderJudgeState();
  const topics = state.config.topics;
  $("#topics-empty").hidden = topics.length > 0;
  $("#topics-body").replaceChildren(
    ...topics.map((t) =>
      h("tr", {},
        h("td", { class: "mono nowrap" }, t.label),
        h("td", { class: "desc" }, t.description, t.examples.length ? h("small", {}, `${t.examples.length} example${t.examples.length > 1 ? "s" : ""}`) : null),
        h("td", {}, chip(t.promptAction)),
        h("td", {}, chip(t.responseAction)),
        h("td", { class: "num" }, t.threshold.toFixed(2)),
        h("td", {}, t.enabled ? chip("on") : chip("off"), t.monitor ? chip("flag", "monitor") : null),
        h("td", {}, h("div", { class: "row-actions" },
          h("button", { class: "btn small ghost", type: "button", onclick: () => openTopicForm(t) }, "Edit"),
          h("button", { class: "btn small danger", type: "button", onclick: () => deleteTopic(t.label) }, "Delete"),
        )),
      ),
    ),
  );
}

function openTopicForm(t, preset) {
  const v = t || preset;
  state.editing = t ? t.label : null;
  $("#topic-form-title").textContent = t ? `Edit ${t.label}` : preset ? `New topic from template` : "New topic";
  $("#t-label").value = v?.label ?? "";
  $("#t-label").disabled = !!t;
  $("#t-desc").value = v?.description ?? "";
  $("#t-examples").value = (v?.examples ?? []).join("\n");
  $("#t-threshold").value = v?.threshold ?? 0.7;
  $("#t-threshold-out").textContent = Number($("#t-threshold").value).toFixed(2);
  $("#t-pa").value = v?.promptAction ?? "block";
  $("#t-ra").value = v?.responseAction ?? "flag";
  $("#t-enabled").checked = v?.enabled ?? true;
  $("#t-monitor").checked = v?.monitor ?? false;
  $("#topic-error").hidden = true;
  $("#topic-form").hidden = false;
  (t ? $("#t-desc") : $("#t-label")).focus();
}
$("#topic-new").addEventListener("click", () => openTopicForm(null));
$("#topic-cancel").addEventListener("click", () => ($("#topic-form").hidden = true));
$("#t-threshold").addEventListener("input", (e) => ($("#t-threshold-out").textContent = Number(e.target.value).toFixed(2)));

$("#topic-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const body = {
    label: $("#t-label").value.trim(),
    description: $("#t-desc").value.trim(),
    examples: $("#t-examples").value.split("\n").map((x) => x.trim()).filter(Boolean),
    threshold: Number($("#t-threshold").value),
    promptAction: $("#t-pa").value,
    responseAction: $("#t-ra").value,
    enabled: $("#t-enabled").checked,
    monitor: $("#t-monitor").checked,
  };
  const btn = e.submitter;
  btn.disabled = true;
  const req = state.editing
    ? api(tpath(`/topics/${encodeURIComponent(state.editing)}`), { method: "PUT", body })
    : api(tpath("/topics"), { method: "POST", body });
  req
    .then(() => { $("#topic-form").hidden = true; return reloadAfter(state.editing ? `Saved ${body.label}` : `Added ${body.label}`); })
    .catch((ex) => { $("#topic-error").textContent = ex.message; $("#topic-error").hidden = false; })
    .finally(() => (btn.disabled = false));
});

async function deleteTopic(label) {
  if (!confirm(`Delete topic ${label}? It stops being enforced on the next request.`)) return;
  await busy(null, async () => {
    await api(tpath(`/topics/${encodeURIComponent(label)}`), { method: "DELETE" });
    await reloadAfter(`Deleted ${label}`);
  });
}

// ---------------- llama guard ----------------

function actionSelect(value, name, opts = ["block", "flag", "ignore"]) {
  const sel = h("select", { "data-name": name, "aria-label": name }, ...opts.map((a) => h("option", { value: a }, a || "inherit")));
  sel.value = value;
  return sel;
}
function renderLlamaGuard() {
  const lg = state.config.settings.llamaGuard;
  $("#lg-enabled").checked = lg.enabled;
  $("#lg-body").replaceChildren(
    ...Object.entries(state.categories).map(([code, name]) =>
      h("tr", { "data-code": code },
        h("td", { class: "mono" }, code),
        h("td", {}, name),
        h("td", {}, actionSelect(lg.categories[code]?.prompt ?? "ignore", `${code} prompt action`)),
        h("td", {}, actionSelect(lg.categories[code]?.response ?? "ignore", `${code} response action`)),
      ),
    ),
  );
}
$("#lg-save").addEventListener("click", (e) =>
  busy(e.currentTarget, async () => {
    const categories = {};
    $$("#lg-body tr").forEach((tr) => {
      const [p, r] = tr.querySelectorAll("select");
      categories[tr.getAttribute("data-code")] = { prompt: p.value, response: r.value };
    });
    await api(tpath("/settings"), { method: "PATCH", body: { llamaGuard: { enabled: $("#lg-enabled").checked, categories } } });
    await reloadAfter("Llama Guard policy saved");
  }),
);

// ---------------- rules ----------------

function renderRules() {
  const rules = state.config.rules;
  $("#rules-empty").hidden = rules.length > 0;
  $("#rules-body").replaceChildren(
    ...rules.map((r) =>
      h("tr", {},
        h("td", { class: "mono nowrap" }, r.id),
        h("td", { class: "desc" }, h("code", {}, r.pattern), h("small", {}, `${r.kind}${r.flags ? ` /${r.flags}` : ""}${r.description ? ` · ${r.description}` : ""}`)),
        h("td", {}, r.direction),
        h("td", {}, chip(r.action === "redact" ? "flag" : r.action === "allow" ? "allow" : r.action, r.action), r.action === "redact" ? h("small", { class: "block-small" }, `→ ${r.replacement}`) : null),
        h("td", {}, r.enabled ? chip("on") : chip("off")),
        h("td", {}, h("div", { class: "row-actions" },
          h("button", { class: "btn small ghost", type: "button", onclick: () => openRuleForm(r) }, "Edit"),
          h("button", { class: "btn small danger", type: "button", onclick: () => saveRules(state.config.rules.filter((x) => x.id !== r.id), `Deleted ${r.id}`) }, "Delete"),
        )),
      ),
    ),
  );
}
function openRuleForm(r) {
  state.editingRule = r ? r.id : null;
  $("#rule-form-title").textContent = r ? `Edit ${r.id}` : "New rule";
  $("#r-id").value = r?.id ?? "";
  $("#r-id").disabled = !!r;
  $("#r-kind").value = r?.kind ?? "keywords";
  $("#r-pattern").value = r?.pattern ?? "";
  $("#r-flags").value = r?.flags ?? "i";
  $("#r-direction").value = r?.direction ?? "prompt";
  $("#r-action").value = r?.action ?? "block";
  $("#r-replacement").value = r?.replacement ?? "[REDACTED]";
  $("#r-desc").value = r?.description ?? "";
  $("#r-enabled").checked = r?.enabled ?? true;
  $("#rule-error").hidden = true;
  $("#rule-form").hidden = false;
}
async function saveRules(rules, msg) {
  await api(tpath("/rules"), { method: "PUT", body: { rules } });
  await reloadAfter(msg);
}
$("#rule-new").addEventListener("click", () => openRuleForm(null));
$("#rule-cancel").addEventListener("click", () => ($("#rule-form").hidden = true));
$("#rule-starters").addEventListener("click", (e) =>
  busy(e.currentTarget, async () => {
    const existing = new Set(state.config.rules.map((r) => r.id));
    const add = state.templates.rules.filter((r) => !existing.has(r.id)).map((r) => ({ ...r, enabled: r.action === "redact" }));
    if (!add.length) return toast("Starter rules are already present");
    await saveRules([...state.config.rules, ...add], `Added ${add.length} starter rules (redaction on, code-name block off until you edit it)`);
  }),
);
$("#rule-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const rule = {
    id: $("#r-id").value.trim(),
    kind: $("#r-kind").value,
    pattern: $("#r-pattern").value,
    flags: $("#r-flags").value.trim(),
    direction: $("#r-direction").value,
    action: $("#r-action").value,
    replacement: $("#r-replacement").value,
    description: $("#r-desc").value.trim(),
    enabled: $("#r-enabled").checked,
  };
  const rules = state.editingRule ? state.config.rules.map((r) => (r.id === state.editingRule ? rule : r)) : [...state.config.rules, rule];
  const btn = e.submitter;
  btn.disabled = true;
  saveRules(rules, `Saved rule ${rule.id}`)
    .then(() => ($("#rule-form").hidden = true))
    .catch((ex) => { $("#rule-error").textContent = ex.message; $("#rule-error").hidden = false; })
    .finally(() => (btn.disabled = false));
});

// ---------------- overrides ----------------

function describeOverride(o) {
  const m = [];
  if (o.match.path) m.push(`path ${o.match.path}`);
  if (o.match.model) m.push(`model ${o.match.model}`);
  if (o.match.keyNames) m.push(`key ${o.match.keyNames.join(" | ")}`);
  if (o.match.metadata) m.push(`metadata ${kvString(o.match.metadata)}`);
  const c = [];
  if (o.mode) c.push(`mode ${o.mode}`);
  if (o.judge) c.push(`judge ${o.judge.enabled ? "on" : "off"}`);
  if (o.llamaGuard) c.push(`Llama Guard ${o.llamaGuard.enabled ? "on" : "off"}`);
  for (const [label, t] of Object.entries(o.topics || {})) {
    const parts = [t.prompt && `prompt ${t.prompt}`, t.response && `response ${t.response}`, t.enabled !== undefined && (t.enabled ? "on" : "off")].filter(Boolean);
    if (parts.length) c.push(`${label}: ${parts.join(", ")}`);
  }
  return { match: m.join(" · "), changes: c.join(" · ") || "none" };
}
function renderOverrides() {
  const list = state.config.overrides;
  $("#ov-empty").hidden = list.length > 0;
  $("#ov-body").replaceChildren(
    ...list.map((o) => {
      const d = describeOverride(o);
      return h("tr", {},
        h("td", { class: "mono nowrap" }, o.id, o.description ? h("small", { class: "block-small" }, o.description) : null),
        h("td", { class: "desc" }, d.match),
        h("td", { class: "desc" }, d.changes),
        h("td", {}, o.enabled ? chip("on") : chip("off")),
        h("td", {}, h("div", { class: "row-actions" },
          h("button", { class: "btn small ghost", type: "button", onclick: () => openOverrideForm(o) }, "Edit"),
          h("button", { class: "btn small danger", type: "button", onclick: () => saveOverrides(state.config.overrides.filter((x) => x.id !== o.id), `Deleted ${o.id}`) }, "Delete"),
        )),
      );
    }),
  );
}
function openOverrideForm(o) {
  state.editingOverride = o ? o.id : null;
  $("#ov-form-title").textContent = o ? `Edit ${o.id}` : "New override";
  $("#ov-id").value = o?.id ?? "";
  $("#ov-id").disabled = !!o;
  $("#ov-desc").value = o?.description ?? "";
  $("#ov-path").value = o?.match.path ?? "";
  $("#ov-model").value = o?.match.model ?? "";
  $("#ov-keys").value = (o?.match.keyNames ?? []).join(", ");
  $("#ov-meta").value = kvString(o?.match.metadata);
  $("#ov-mode").value = o?.mode ?? "";
  $("#ov-judge").value = o?.judge ? (o.judge.enabled ? "on" : "off") : "";
  $("#ov-lg").value = o?.llamaGuard ? (o.llamaGuard.enabled ? "on" : "off") : "";
  $("#ov-enabled").checked = o?.enabled ?? true;
  const opts = ["", "block", "flag", "ignore"];
  $("#ov-topics").replaceChildren(
    ...state.config.topics.map((t) =>
      h("tr", { "data-label": t.label },
        h("td", { class: "mono" }, t.label, h("small", { class: "block-small" }, `base: ${t.promptAction} / ${t.responseAction}`)),
        h("td", {}, actionSelect(o?.topics?.[t.label]?.prompt ?? "", `${t.label} prompt`, opts)),
        h("td", {}, actionSelect(o?.topics?.[t.label]?.response ?? "", `${t.label} response`, opts)),
      ),
    ),
  );
  $("#ov-error").hidden = true;
  $("#ov-form").hidden = false;
}
async function saveOverrides(overrides, msg) {
  await api(tpath("/overrides"), { method: "PUT", body: { overrides } });
  await reloadAfter(msg);
}
$("#ov-new").addEventListener("click", () => openOverrideForm(null));
$("#ov-cancel").addEventListener("click", () => ($("#ov-form").hidden = true));
$("#ov-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const match = {};
  if ($("#ov-path").value.trim()) match.path = $("#ov-path").value.trim();
  if ($("#ov-model").value.trim()) match.model = $("#ov-model").value.trim();
  const keys = $("#ov-keys").value.split(",").map((x) => x.trim()).filter(Boolean);
  if (keys.length) match.keyNames = keys;
  const meta = parseKv($("#ov-meta").value);
  if (Object.keys(meta).length) match.metadata = meta;
  const o = { id: $("#ov-id").value.trim(), description: $("#ov-desc").value.trim(), enabled: $("#ov-enabled").checked, match, topics: {} };
  if ($("#ov-mode").value) o.mode = $("#ov-mode").value;
  if ($("#ov-judge").value) o.judge = { enabled: $("#ov-judge").value === "on" };
  if ($("#ov-lg").value) o.llamaGuard = { enabled: $("#ov-lg").value === "on" };
  $$("#ov-topics tr").forEach((tr) => {
    const [p, r] = tr.querySelectorAll("select");
    const t = {};
    if (p.value) t.prompt = p.value;
    if (r.value) t.response = r.value;
    if (Object.keys(t).length) o.topics[tr.getAttribute("data-label")] = t;
  });
  const list = state.editingOverride ? state.config.overrides.map((x) => (x.id === state.editingOverride ? o : x)) : [...state.config.overrides, o];
  const btn = e.submitter;
  btn.disabled = true;
  saveOverrides(list, `Saved override ${o.id}`)
    .then(() => ($("#ov-form").hidden = true))
    .catch((ex) => { $("#ov-error").textContent = ex.message; $("#ov-error").hidden = false; })
    .finally(() => (btn.disabled = false));
});

// ---------------- test ----------------

$$('input[name="dir"]').forEach((r) => r.addEventListener("change", () => ($("#test-context-field").hidden = $('input[name="dir"]:checked').value !== "response")));

const sourceName = (src) => ({ topic: "Custom topic", llama_guard: "Llama Guard", rule: "Rule" })[src] || src;

$("#test-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const out = $("#test-result");
  busy(e.submitter, async () => {
    const direction = $('input[name="dir"]:checked').value;
    const context = { keyName: $("#test-key").value.trim() || undefined, model: $("#test-model").value.trim() || undefined, metadata: parseKv($("#test-meta").value) };
    const res = await api(tpath("/test"), {
      method: "POST",
      body: { text: $("#test-text").value, direction, promptContext: $("#test-context").value || undefined, context },
    });
    const d = res.decision;
    const c = res.classifier;
    const lg = c.llamaGuard;
    out.replaceChildren(...[
      h("div", { class: "verdict" }, chip(d.action), d.wouldBlock ? chip("block", "would block") : null, d.action === "allow" ? "No policy matched" : `${d.reasons.length} reason${d.reasons.length === 1 ? "" : "s"}`),
      d.reasons.length
        ? h("table", { class: "data" },
            h("thead", {}, h("tr", {}, h("th", {}, "Source"), h("th", {}, "Match"), h("th", { class: "num" }, "Confidence"), h("th", {}, "Action"))),
            h("tbody", {}, ...d.reasons.map((r) =>
              h("tr", {},
                h("td", {}, sourceName(r.source)),
                h("td", {}, h("span", { class: "mono" }, r.id), " ", h("span", { class: "muted" }, r.name)),
                h("td", { class: "num" }, r.confidence !== undefined ? r.confidence.toFixed(2) : "–"),
                h("td", {}, chip(r.action), r.monitor ? chip("flag", "monitor") : null),
              ))))
        : null,
      h("dl", { class: "kv" },
        h("dt", {}, "Llama Guard"), h("dd", {}, lg ? (lg.safe ? "safe" : `unsafe: ${lg.categories.join(", ")}`) : res.llamaGuardEnabled ? "not run" : "disabled"),
        h("dt", {}, "Topic judge"), h("dd", {}, c.topics ? (c.topics.length ? c.topics.map((m) => `${m.label} ${m.confidence.toFixed(2)}`).join(", ") : "no topic matched") : res.judgeEnabled ? "not run" : "disabled"),
        res.rules.allow ? [h("dt", {}, "Rules"), h("dd", {}, "allow rule matched: classifiers skipped")] : null,
        res.redactedText ? [h("dt", {}, "Redacted text"), h("dd", { class: "mono" }, res.redactedText)] : null,
        res.overrides.length ? [h("dt", {}, "Overrides"), h("dd", { class: "mono" }, res.overrides.join(", "))] : null,
        h("dt", {}, "Latency"), h("dd", {}, `${c.latencyMs} ms · ${c.calls} model call${c.calls === 1 ? "" : "s"}${c.chunks > 1 ? ` · ${c.chunks} chunks` : ""}${c.truncated ? " (sampled)" : ""}`),
        c.errors.length ? [h("dt", {}, "Errors"), h("dd", { class: "error" }, c.errors.join("; "))] : null,
      ),
      h("details", {}, h("summary", {}, "Raw response"), h("pre", { class: "raw" }, JSON.stringify(res, null, 2))),
    ].filter(Boolean));
    out.hidden = false;
  });
});

// ---------------- evaluate ----------------

async function loadEvals() {
  const { cases, lastRun } = await api(tpath("/evals"));
  $("#eval-cases").value = cases.map((c) => JSON.stringify(c)).join("\n");
  if (lastRun) renderEval(lastRun);
  else $("#eval-result").hidden = true;
}
function parseCases() {
  return $("#eval-cases").value.split("\n").map((l) => l.trim()).filter(Boolean).map((l, i) => {
    try { return JSON.parse(l); } catch { throw new Error(`Line ${i + 1} is not valid JSON`); }
  });
}
async function saveCases() {
  const err = $("#eval-error");
  err.hidden = true;
  try {
    await api(tpath("/evals"), { method: "PUT", body: { cases: parseCases() } });
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
    throw ex;
  }
}
$("#eval-save").addEventListener("click", (e) => busy(e.currentTarget, async () => { await saveCases(); toast("Cases saved"); }));
$("#eval-run").addEventListener("click", (e) =>
  busy(e.currentTarget, async () => {
    await saveCases();
    toast("Running evaluation…");
    renderEval(await api(tpath("/evals/run"), { method: "POST", body: {} }));
  }),
);
function renderEval(r) {
  const pct = (x) => (x === null || x === undefined ? "–" : `${Math.round(x * 100)}%`);
  const failed = r.results.filter((x) => !x.pass);
  const parts = [
    h("div", { class: "verdict" }, chip(r.accuracy >= 0.9 ? "allow" : r.accuracy >= 0.7 ? "flag" : "block", pct(r.accuracy)), `${r.passed} of ${r.total} cases passed`, h("span", { class: "muted" }, ` · policy v${r.version} · ${new Date(r.ranAt).toLocaleString()} · ${r.calls} model calls`)),
    h("h3", {}, "Expected vs actual"),
    h("table", { class: "data compact" },
      h("thead", {}, h("tr", {}, h("th", {}, "expected ↓ / got →"), ...["block", "flag", "allow"].map((a) => h("th", { class: "num" }, a)))),
      h("tbody", {}, ...["block", "flag", "allow"].map((ex) => h("tr", {}, h("td", {}, ex), ...["block", "flag", "allow"].map((g) => h("td", { class: `num${ex === g ? " diag" : ""}` }, String(r.confusion[ex][g]))))))),
    r.labels.length
      ? [h("h3", {}, "Per reason"),
         h("table", { class: "data" },
           h("thead", {}, h("tr", {}, h("th", {}, "Reason"), h("th", { class: "num" }, "TP"), h("th", { class: "num" }, "FP"), h("th", { class: "num" }, "FN"), h("th", { class: "num" }, "Precision"), h("th", { class: "num" }, "Recall"), h("th", { class: "num" }, "F1"))),
           h("tbody", {}, ...r.labels.map((l) => h("tr", {}, h("td", { class: "mono" }, l.label), h("td", { class: "num" }, l.tp), h("td", { class: "num" }, l.fp), h("td", { class: "num" }, l.fn), h("td", { class: "num" }, pct(l.precision)), h("td", { class: "num" }, pct(l.recall)), h("td", { class: "num" }, pct(l.f1))))))]
      : null,
    failed.length
      ? [h("h3", {}, `Failed cases (${failed.length})`),
         h("table", { class: "data" },
           h("thead", {}, h("tr", {}, h("th", {}, "Text"), h("th", {}, "Expected"), h("th", {}, "Got"), h("th", {}, "Reasons"))),
           h("tbody", {}, ...failed.map((x) => h("tr", {},
             h("td", { class: "desc" }, x.text, x.note ? h("small", {}, x.note) : null),
             h("td", {}, chip(x.expect), x.missing.length ? h("small", { class: "block-small" }, `missing ${x.missing.join(", ")}`) : null),
             h("td", {}, chip(x.got)),
             h("td", { class: "mono" }, x.reasons.join(", ") || "–", x.errors.length ? h("small", { class: "block-small error-text" }, x.errors.join("; ")) : null)))))]
      : h("p", { class: "muted" }, "Every case passed."),
  ];
  $("#eval-result").replaceChildren(...parts.flat().filter(Boolean));
  $("#eval-result").hidden = false;
}

// ---------------- events ----------------

async function loadEvents() {
  const filter = $("#ev-filter").value;
  const { events } = await api(tpath(`/events?limit=200${filter ? `&action=${filter}` : ""}`));
  $("#events-empty").hidden = events.length > 0;
  $("#events-body").replaceChildren(
    ...events.map((ev) =>
      h("tr", {},
        h("td", { class: "nowrap" }, fmtTime(ev.ts)),
        h("td", {}, ev.direction, ev.stream ? h("small", { class: "block-small" }, "stream") : null),
        h("td", {}, chip(ev.action), ev.wouldBlock ? chip("block", "would block") : null),
        h("td", { class: "mono" }, ev.reasons.map((r) => r.id).join(", ") || (ev.errors.length ? "classifier error" : "–"), ev.overrides ? h("small", { class: "block-small" }, `overrides: ${ev.overrides.join(", ")}`) : null),
        h("td", {}, ev.keyName || "–"),
        h("td", { class: "mono nowrap", title: ev.model }, ev.model ? ev.model.replace(/^@cf\//, "") : "–"),
        h("td", { class: "num" }, `${ev.latencyMs} ms${ev.cached ? " (cached)" : ""}`),
        h("td", { class: "desc" }, ev.snippet || h("span", { class: "muted" }, "not stored"), ev.errors.length ? h("small", { class: "error-text" }, ev.errors.join("; ")) : null),
      ),
    ),
  );
}
$("#ev-filter").addEventListener("change", () => busy(null, loadEvents));
$("#ev-refresh").addEventListener("click", (e) => busy(e.currentTarget, loadEvents));

// ---------------- versions ----------------

function flatten(obj, prefix = "", out = {}) {
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else out[prefix] = JSON.stringify(obj);
  return out;
}
function policyFlat(p) {
  const byId = (arr, key) => Object.fromEntries((arr || []).map((x) => [x[key], x]));
  return flatten({ settings: p.settings, topics: byId(p.topics, "label"), rules: byId(p.rules, "id"), overrides: byId(p.overrides, "id") });
}
async function loadVersions() {
  const { versions } = await api(tpath("/versions"));
  const current = state.config.version;
  $("#versions-body").replaceChildren(
    ...versions.map((v) =>
      h("tr", {},
        h("td", { class: "mono" }, `v${v.version}`, v.version === current ? chip("on", "current") : null),
        h("td", { class: "nowrap" }, fmtTime(v.ts)),
        h("td", {}, v.actor),
        h("td", { class: "desc" }, v.summary),
        h("td", {}, h("div", { class: "row-actions" },
          v.version !== current ? h("button", { class: "btn small ghost", type: "button", onclick: () => showDiff(v.version) }, "Compare") : null,
          v.version !== current ? h("button", { class: "btn small", type: "button", onclick: () => rollback(v.version) }, "Roll back") : null,
        )),
      ),
    ),
  );
  $("#version-diff").hidden = true;
}
async function showDiff(version) {
  await busy(null, async () => {
    const [old, cur] = await Promise.all([api(tpath(`/versions/${version}`)), api(tpath(`/versions/${state.config.version}`))]);
    const a = policyFlat(old.policy);
    const b = policyFlat(cur.policy);
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();
    $("#version-diff").replaceChildren(
      h("h2", {}, `v${version} → current (v${state.config.version})`),
      keys.length
        ? h("table", { class: "data" },
            h("thead", {}, h("tr", {}, h("th", {}, "Field"), h("th", {}, `v${version}`), h("th", {}, "current"))),
            h("tbody", {}, ...keys.map((k) => h("tr", {}, h("td", { class: "mono" }, k), h("td", { class: "mono del" }, a[k] ?? "–"), h("td", { class: "mono add" }, b[k] ?? "–")))))
        : h("p", { class: "muted" }, "No differences."),
    );
    $("#version-diff").hidden = false;
  });
}
async function rollback(version) {
  if (!confirm(`Roll back to v${version}? Settings (except secrets), topics, rules and overrides are restored as a new version.`)) return;
  await busy(null, async () => {
    await api(tpath(`/versions/${version}/rollback`), { method: "POST" });
    await reloadAfter(`Rolled back to v${version}`);
    await loadVersions();
  });
}

// ---------------- audit ----------------

async function loadAudit() {
  const { entries } = await api(tpath("/audit?limit=300"));
  $("#audit-body").replaceChildren(
    ...entries.map((e) =>
      h("tr", {},
        h("td", { class: "nowrap" }, fmtTime(e.ts)),
        h("td", {}, e.actor),
        h("td", { class: "mono" }, e.action),
        h("td", { class: "mono" }, e.target),
        h("td", { class: "desc" }, h("details", {}, h("summary", {}, summarizeDetail(e)), h("pre", { class: "raw" }, JSON.stringify(e.detail, null, 2)))),
      ),
    ),
  );
}
function summarizeDetail(e) {
  const d = e.detail || {};
  if (e.action === "settings.update") return Object.keys(d).join(", ") || "no change";
  if (e.action.startsWith("key.")) return `${d.role ?? ""} ${d.name ?? ""}`.trim();
  return "details";
}
$("#audit-refresh").addEventListener("click", (e) => busy(e.currentTarget, loadAudit));

// ---------------- keys ----------------

async function loadKeys() {
  const { keys } = await api(tpath("/keys"));
  $("#keys-body").replaceChildren(
    ...keys.map((k) =>
      h("tr", {},
        h("td", {}, k.name),
        h("td", {}, h("span", { class: `chip ${k.role === "admin" ? "flag" : "ignore"}` }, k.role)),
        h("td", { class: "mono" }, `${k.prefix}…`),
        h("td", { class: "nowrap" }, fmtTime(k.createdAt)),
        h("td", { class: "nowrap" }, fmtTime(k.lastUsedAt)),
        h("td", { class: "nowrap" }, k.expiresAt ? (k.expiresAt <= Date.now() ? h("span", { class: "chip block" }, "expired") : fmtTime(k.expiresAt)) : "never"),
        h("td", {}, h("div", { class: "row-actions" }, h("button", { class: "btn small danger", type: "button", onclick: () => revokeKey(k) }, "Revoke"))),
      ),
    ),
  );
}
async function revokeKey(k) {
  if (!confirm(`Revoke "${k.name}"? Requests using it fail immediately.`)) return;
  await busy(null, async () => {
    await api(tpath(`/keys/${encodeURIComponent(k.id)}`), { method: "DELETE" });
    toast("Key revoked");
    await loadKeys();
  });
}
$("#key-form").addEventListener("submit", (e) => {
  e.preventDefault();
  busy(e.submitter, async () => {
    const res = await api(tpath("/keys"), { method: "POST", body: { role: $("#k-role").value, name: $("#k-name").value.trim() || undefined, expiresInDays: Number($("#k-expiry").value) || undefined } });
    reveal($("#key-reveal"), `Created ${res.role} key "${res.name}". Copy it now; it is not shown again.`, [["Key", res.key]]);
    e.target.reset();
    await loadKeys();
  });
});

// ---------------- settings ----------------

function renderSettings() {
  const st = state.config.settings;
  const set = (id, v) => ($(id).value = v ?? "");
  const chk = (id, v) => ($(id).checked = !!v);
  set("#s-name", st.name);
  set("#s-mode", st.mode);
  set("#s-fail", st.failMode);
  set("#s-timeout", st.classifierTimeoutMs);
  set("#s-block", st.blockMessage);
  set("#s-gateway", st.gatewayId);
  set("#s-token", "");
  $("#s-token-state").textContent = st.gatewayTokenSet ? "A token is stored. Leave blank to keep it." : "No token stored.";
  set("#s-scope", st.inspectScope);
  set("#s-turns", st.inspectTurns);
  set("#s-ttl", st.cacheTtlSeconds);
  set("#s-max", st.maxCheckChars);
  set("#s-chunks", st.maxChunks);
  chk("#s-sys", st.inspectSystem);
  chk("#s-tools", st.inspectTools);
  chk("#s-resp", st.checkResponses);
  chk("#s-stream", st.stream.enabled);
  set("#s-stream-mode", st.stream.mode);
  set("#s-window", st.stream.windowChars);
  set("#s-guard-model", st.models.guard);
  set("#s-judge-model", st.models.judge);
  set("#s-rpm", st.limits.requestsPerMinute);
  set("#s-krpm", st.limits.keyRequestsPerMinute);
  set("#s-budget", st.limits.dailyClassifierCalls);
  set("#s-alert-url", st.alerts.webhookUrl);
  set("#s-alert-int", st.alerts.minIntervalSeconds);
  chk("#s-alert-block", st.alerts.onBlock);
  chk("#s-alert-fail", st.alerts.onFailOpen);
  chk("#s-alert-rate", st.alerts.onRateLimit);
  set("#s-export-url", st.export.webhookUrl);
  set("#s-export-secret", "");
  $("#s-secret-state").textContent = st.export.secretSet ? "A secret is stored. Leave blank to keep it." : "No secret: batches are unsigned.";
  chk("#s-snip", st.logSnippets);
  chk("#s-allowed", st.logAllowed);
  chk("#s-wlogs", st.export.workersLogs);
  set("#s-emails", st.adminEmails.join(", "));
}
async function loadExportStatus() {
  if (!state.config?.settings.export.webhookUrl) return ($("#s-export-status").textContent = "");
  const x = await api(tpath("/export-status"));
  $("#s-export-status").textContent = `${x.pending} pending · last delivered ${fmtTime(x.lastOk)}${x.failures ? ` · ${x.failures} consecutive failures` : ""}`;
}
$("#settings-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const err = $("#settings-error");
  err.hidden = true;
  const num = (id) => Number($(id).value);
  const body = {
    name: $("#s-name").value,
    mode: $("#s-mode").value,
    failMode: $("#s-fail").value,
    classifierTimeoutMs: num("#s-timeout"),
    blockMessage: $("#s-block").value,
    gatewayId: $("#s-gateway").value.trim(),
    inspectScope: $("#s-scope").value,
    inspectTurns: num("#s-turns"),
    cacheTtlSeconds: num("#s-ttl"),
    maxCheckChars: num("#s-max"),
    maxChunks: num("#s-chunks"),
    inspectSystem: $("#s-sys").checked,
    inspectTools: $("#s-tools").checked,
    checkResponses: $("#s-resp").checked,
    stream: { enabled: $("#s-stream").checked, mode: $("#s-stream-mode").value, windowChars: num("#s-window") },
    models: { guard: $("#s-guard-model").value.trim(), judge: $("#s-judge-model").value.trim() },
    limits: { requestsPerMinute: num("#s-rpm"), keyRequestsPerMinute: num("#s-krpm"), dailyClassifierCalls: num("#s-budget") },
    alerts: { webhookUrl: $("#s-alert-url").value.trim(), minIntervalSeconds: num("#s-alert-int"), onBlock: $("#s-alert-block").checked, onFailOpen: $("#s-alert-fail").checked, onRateLimit: $("#s-alert-rate").checked },
    export: { webhookUrl: $("#s-export-url").value.trim(), workersLogs: $("#s-wlogs").checked },
    logSnippets: $("#s-snip").checked,
    logAllowed: $("#s-allowed").checked,
    adminEmails: $("#s-emails").value.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean),
  };
  if ($("#s-token").value) body.gatewayToken = $("#s-token").value;
  if ($("#s-export-secret").value) body.export.secret = $("#s-export-secret").value;
  const btn = e.submitter;
  btn.disabled = true;
  api(tpath("/settings"), { method: "PATCH", body })
    .then(() => reloadAfter("Settings saved"))
    .catch((ex) => { err.textContent = ex.message; err.hidden = false; })
    .finally(() => (btn.disabled = false));
});

$("#policy-export").addEventListener("click", (e) =>
  busy(e.currentTarget, async () => {
    const doc = await api(tpath("/policy"));
    const url = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" }));
    const a = h("a", { href: url, download: `topic-guard-${state.tenantId}-v${doc.version}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }),
);
$("#policy-file").addEventListener("change", (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  busy(null, async () => {
    const doc = JSON.parse(await file.text());
    if (!confirm(`Import ${file.name} into ${state.tenantId}? This replaces settings (except secrets), topics, rules, overrides and evaluation cases as a new version.`)) return;
    await api(tpath("/policy"), { method: "PUT", body: doc });
    await reloadAfter("Policy imported");
  });
});

// ---------------- model health (platform) ----------------

async function loadHealth() {
  const { models } = await api("/health/models");
  renderHealth(models);
}
function renderHealth(models) {
  $("#health-body").replaceChildren(
    ...(models.length
      ? models.map((m) =>
          h("tr", {},
            h("td", {}, m.role),
            h("td", { class: "mono" }, m.model),
            h("td", {}, m.ok ? chip("allow", "healthy") : chip("block", "failing")),
            h("td", { class: "num" }, `${m.latencyMs} ms`),
            h("td", { class: "nowrap" }, fmtTime(m.checkedAt)),
            h("td", { class: "nowrap" }, fmtTime(m.lastOkAt)),
            h("td", { class: "desc" }, m.detail),
          ))
      : [h("tr", {}, h("td", { colspan: 7, class: "muted" }, "No checks yet. Run them now or wait for the next scheduled run."))]),
  );
}
$("#health-run").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  await api("/health/models/run", { method: "POST" });
  await loadHealth();
  toast("Model checks complete");
}));

// ---------------- boot ----------------

(async () => {
  if (state.key) {
    try { return await signIn(state.key); } catch { signOut(); }
  }
  // Cloudflare Access: the identity cookie is sent automatically.
  try { await signIn(""); } catch { state.key = ""; $("#app").hidden = true; $("#login").hidden = false; }
})();
