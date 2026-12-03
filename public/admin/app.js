// Topic Guard admin UI. Vanilla JS, no build step. All user data is rendered via textContent.
"use strict";

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const STORE_KEY = "topic-guard-key";

const state = {
  key: sessionStorage.getItem(STORE_KEY) || "",
  me: null, // { kind: "platform" } | { kind: "tenant", tenantId }
  tenantId: "",
  config: null,
  categories: {},
  editing: null, // label being edited, or null for new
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
const chip = (action) => h("span", { class: `chip ${action}` }, action);
const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString() : "never");

let toastTimer;
function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = `toast${bad ? " bad" : ""}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3200);
}

async function api(path, opts = {}) {
  const res = await fetch(`/api${path}`, {
    ...opts,
    headers: { authorization: `Bearer ${state.key}`, ...(opts.body ? { "content-type": "application/json" } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    signOut();
    throw new Error("Your session key is no longer valid. Sign in again.");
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
  const me = await api("/me");
  sessionStorage.setItem(STORE_KEY, key);
  state.me = me;
  state.categories = await api("/categories");
  $("#login").hidden = true;
  $("#app").hidden = false;
  $("#who").textContent = me.kind === "platform" ? "Platform admin" : "Tenant admin";
  $("#nav-tenants").hidden = me.kind !== "platform";
  if (me.kind === "platform") {
    $("#tenant-picker").hidden = false;
    await loadTenants();
  } else {
    state.tenantId = me.tenantId;
    $("#tenant-label").textContent = me.tenantId;
    await loadTenant();
  }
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

function show(view) {
  $$(".sidenav button").forEach((b) => (b.getAttribute("data-view") === view ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current")));
  $$("[data-panel]").forEach((p) => (p.hidden = p.getAttribute("data-panel") !== view));
  if (view === "events") loadEvents();
  if (view === "keys") loadKeys();
  if (view === "tenants") loadTenants();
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
        h("td", { class: "nowrap" }, fmtTime(t.createdAt)),
        h("td", {}, h("div", { class: "row-actions" },
          h("button", { class: "btn small ghost", type: "button", onclick: () => { state.tenantId = t.id; sel.value = t.id; loadTenant(); show("topics"); } }, "Open"),
          h("button", { class: "btn small danger", type: "button", onclick: () => deleteTenant(t.id) }, "Delete"),
        )),
      ),
    ),
  );
  if (state.tenantId) await loadTenant();
  else show("tenants");
}
$("#tenant-select").addEventListener("change", (e) => { state.tenantId = e.target.value; loadTenant(); });

async function deleteTenant(id) {
  if (!confirm(`Delete tenant ${id}? Its topics, keys and events are erased and its keys stop working immediately.`)) return;
  await busy(null, async () => {
    await api(`/tenants/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (state.tenantId === id) state.tenantId = "";
    toast(`Deleted ${id}`);
    await loadTenants();
  });
}

$("#tenant-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const btn = e.submitter;
  busy(btn, async () => {
    const res = await api("/tenants", { method: "POST", body: { id: $("#tn-id").value.trim(), name: $("#tn-name").value.trim() || undefined, gatewayId: $("#tn-gw").value.trim() } });
    reveal($("#tenant-reveal"), `Tenant ${res.id} created. Copy both keys now; they are not shown again.`, [["Admin key", res.adminKey], ["Proxy key", res.proxyKey]]);
    e.target.reset();
    state.tenantId = res.id;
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
          h("svg", { class: "icon", "aria-hidden": "true" }, svgUse("#i-copy")), "Copy"),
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
  renderTopics();
  renderLlamaGuard();
  renderSettings();
}

// ---------------- topics ----------------

function renderJudgeState() {
  const s = state.config.settings;
  const judgeOn = s.judge?.enabled !== false;
  $("#judge-enabled").checked = judgeOn;
  $("#judge-off").hidden = judgeOn;
  $("#all-off").hidden = judgeOn || s.llamaGuard.enabled;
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
    .then(async () => {
      toast(enabled ? "Topic judge enabled" : "Topic judge disabled");
      await loadTenant();
    })
    .catch((ex) => {
      input.checked = !enabled;
      toast(ex.message);
    })
    .finally(() => (input.disabled = false));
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
        h("td", {}, t.enabled ? h("span", { class: "chip on" }, "on") : h("span", { class: "chip off" }, "off")),
        h("td", {}, h("div", { class: "row-actions" },
          h("button", { class: "btn small ghost", type: "button", onclick: () => openTopicForm(t) }, "Edit"),
          h("button", { class: "btn small danger", type: "button", onclick: () => deleteTopic(t.label) }, "Delete"),
        )),
      ),
    ),
  );
}

function openTopicForm(t) {
  state.editing = t ? t.label : null;
  $("#topic-form-title").textContent = t ? `Edit ${t.label}` : "New topic";
  $("#t-label").value = t?.label ?? "";
  $("#t-label").disabled = !!t;
  $("#t-desc").value = t?.description ?? "";
  $("#t-examples").value = (t?.examples ?? []).join("\n");
  $("#t-threshold").value = t?.threshold ?? 0.7;
  $("#t-threshold-out").textContent = Number($("#t-threshold").value).toFixed(2);
  $("#t-pa").value = t?.promptAction ?? "block";
  $("#t-ra").value = t?.responseAction ?? "flag";
  $("#t-enabled").checked = t?.enabled ?? true;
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
    examples: $("#t-examples").value.split("\n").map((s) => s.trim()).filter(Boolean),
    threshold: Number($("#t-threshold").value),
    promptAction: $("#t-pa").value,
    responseAction: $("#t-ra").value,
    enabled: $("#t-enabled").checked,
  };
  const btn = e.submitter;
  btn.disabled = true;
  const req = state.editing
    ? api(tpath(`/topics/${encodeURIComponent(state.editing)}`), { method: "PUT", body })
    : api(tpath("/topics"), { method: "POST", body });
  req
    .then(async () => {
      $("#topic-form").hidden = true;
      toast(state.editing ? `Saved ${body.label}` : `Added ${body.label}`);
      await loadTenant();
    })
    .catch((ex) => {
      $("#topic-error").textContent = ex.message;
      $("#topic-error").hidden = false;
    })
    .finally(() => (btn.disabled = false));
});

async function deleteTopic(label) {
  if (!confirm(`Delete topic ${label}? It stops being enforced on the next request.`)) return;
  await busy(null, async () => {
    await api(tpath(`/topics/${encodeURIComponent(label)}`), { method: "DELETE" });
    toast(`Deleted ${label}`);
    await loadTenant();
  });
}

// ---------------- llama guard ----------------

function actionSelect(value, name) {
  const s = h("select", { "data-name": name, "aria-label": name }, ...["block", "flag", "ignore"].map((a) => h("option", { value: a }, a)));
  s.value = value;
  return s;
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
    toast("Llama Guard policy saved");
    await loadTenant();
  }),
);

// ---------------- test ----------------

$$('input[name="dir"]').forEach((r) => r.addEventListener("change", () => ($("#test-context-field").hidden = $('input[name="dir"]:checked').value !== "response")));

$("#test-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const out = $("#test-result");
  busy(e.submitter, async () => {
    const direction = $('input[name="dir"]:checked').value;
    const res = await api(tpath("/test"), {
      method: "POST",
      body: { text: $("#test-text").value, direction, promptContext: $("#test-context").value || undefined },
    });
    const d = res.decision;
    const c = res.classifier;
    const lg = c.llamaGuard;
    out.replaceChildren(
      h("div", { class: "verdict" }, chip(d.action), d.action === "allow" ? "No policy matched" : `${d.reasons.length} reason${d.reasons.length === 1 ? "" : "s"}`),
      d.reasons.length
        ? h("table", { class: "data" },
            h("thead", {}, h("tr", {}, h("th", {}, "Source"), h("th", {}, "Match"), h("th", { class: "num" }, "Confidence"), h("th", {}, "Action"))),
            h("tbody", {}, ...d.reasons.map((r) =>
              h("tr", {},
                h("td", {}, r.source === "topic" ? "Custom topic" : "Llama Guard"),
                h("td", {}, h("span", { class: "mono" }, r.id), " ", h("span", { class: "muted" }, r.name)),
                h("td", { class: "num" }, r.confidence !== undefined ? r.confidence.toFixed(2) : "–"),
                h("td", {}, chip(r.action)),
              ))))
        : null,
      h("dl", { class: "kv" },
        h("dt", {}, "Llama Guard"), h("dd", {}, lg ? (lg.safe ? "safe" : `unsafe: ${lg.categories.join(", ")}`) : "not run"),
        h("dt", {}, "Topic judge"), h("dd", {}, c.topics ? (c.topics.length ? c.topics.map((m) => `${m.label} ${m.confidence.toFixed(2)}`).join(", ") : "no topic matched") : state.config.settings.judge?.enabled === false ? "disabled" : "not run"),
        h("dt", {}, "Latency"), h("dd", {}, `${c.latencyMs} ms`),
        c.errors.length ? [h("dt", {}, "Errors"), h("dd", { class: "error" }, c.errors.join("; "))] : null,
      ),
      h("details", {}, h("summary", {}, "Raw response"), h("pre", { class: "raw" }, JSON.stringify(res, null, 2))),
    );
    out.hidden = false;
  });
});

// ---------------- events ----------------

async function loadEvents() {
  if (!state.tenantId) return;
  const filter = $("#ev-filter").value;
  const [{ events }, { counts }] = await Promise.all([
    api(tpath(`/events?limit=200${filter ? `&action=${filter}` : ""}`)),
    api(tpath("/stats?hours=24")),
  ]);
  $("#stats").replaceChildren(
    ...[["block", "blocked"], ["flag", "flagged"], ["allow", "allowed"]].map(([a, label]) =>
      h("div", {}, h("dd", {}, String(counts[a] ?? 0)), h("dt", {}, `${label}, last 24h`)),
    ),
  );
  $("#events-empty").hidden = events.length > 0;
  $("#events-body").replaceChildren(
    ...events.map((ev) =>
      h("tr", {},
        h("td", { class: "nowrap" }, fmtTime(ev.ts)),
        h("td", {}, ev.direction),
        h("td", {}, chip(ev.action)),
        h("td", { class: "mono" }, ev.reasons.map((r) => r.id).join(", ") || (ev.errors.length ? "classifier error" : "–")),
        h("td", { class: "mono nowrap", title: ev.model }, ev.model ? ev.model.replace(/^@cf\//, "") : "–"),
        h("td", { class: "num" }, `${ev.latencyMs} ms${ev.cached ? " (cached)" : ""}`),
        h("td", { class: "desc" }, ev.snippet || h("span", { class: "muted" }, "not stored")),
      ),
    ),
  );
}
$("#ev-filter").addEventListener("change", () => busy(null, loadEvents));
$("#ev-refresh").addEventListener("click", (e) => busy(e.currentTarget, loadEvents));

// ---------------- keys ----------------

async function loadKeys() {
  if (!state.tenantId) return;
  const { keys } = await api(tpath("/keys"));
  $("#keys-body").replaceChildren(
    ...keys.map((k) =>
      h("tr", {},
        h("td", {}, k.name),
        h("td", {}, h("span", { class: `chip ${k.role === "admin" ? "flag" : "ignore"}` }, k.role)),
        h("td", { class: "mono" }, `${k.prefix}…`),
        h("td", { class: "nowrap" }, fmtTime(k.createdAt)),
        h("td", { class: "nowrap" }, fmtTime(k.lastUsedAt)),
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
    const res = await api(tpath("/keys"), { method: "POST", body: { role: $("#k-role").value, name: $("#k-name").value.trim() || undefined } });
    reveal($("#key-reveal"), `Created ${res.role} key "${res.name}". Copy it now; it is not shown again.`, [["Key", res.key]]);
    e.target.reset();
    await loadKeys();
  });
});

// ---------------- settings ----------------

function renderSettings() {
  const s = state.config.settings;
  $("#s-name").value = s.name;
  $("#s-gateway").value = s.gatewayId;
  $("#s-token").value = "";
  $("#s-token-state").textContent = s.gatewayTokenSet ? "A token is stored. Leave blank to keep it." : "No token stored.";
  $("#s-fail").value = s.failMode;
  $("#s-scope").value = s.inspectScope;
  $("#s-ttl").value = s.cacheTtlSeconds;
  $("#s-max").value = s.maxCheckChars;
  $("#s-block").value = s.blockMessage;
  $("#s-resp").checked = s.checkResponses;
  $("#s-snip").checked = s.logSnippets;
  $("#s-allowed").checked = s.logAllowed;
}
$("#settings-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const err = $("#settings-error");
  err.hidden = true;
  const body = {
    name: $("#s-name").value,
    gatewayId: $("#s-gateway").value.trim(),
    failMode: $("#s-fail").value,
    inspectScope: $("#s-scope").value,
    cacheTtlSeconds: Number($("#s-ttl").value),
    maxCheckChars: Number($("#s-max").value),
    blockMessage: $("#s-block").value,
    checkResponses: $("#s-resp").checked,
    logSnippets: $("#s-snip").checked,
    logAllowed: $("#s-allowed").checked,
  };
  if ($("#s-token").value) body.gatewayToken = $("#s-token").value;
  const btn = e.submitter;
  btn.disabled = true;
  api(tpath("/settings"), { method: "PATCH", body })
    .then(async () => { toast("Settings saved"); await loadTenant(); })
    .catch((ex) => { err.textContent = ex.message; err.hidden = false; })
    .finally(() => (btn.disabled = false));
});

// ---------------- boot ----------------

if (state.key) signIn(state.key).catch(() => signOut());
else $("#login").hidden = false;
