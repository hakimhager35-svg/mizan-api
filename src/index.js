// Mizan API — Cloudflare Worker (ES module).
//
// Routes:
//   GET  /                     small server-rendered dashboard (stats + recent analyses)
//   GET  /api                   endpoint index
//   GET  /api/health           liveness + database check
//   GET  /api/stats            totals, averages, 24h activity, distributions
//   GET  /api/analyses         newest first (?limit=&before=)
//   GET  /api/analyses/:id     one analysis with its sentence rows
//   POST /api/analyses         store an analysis (alias: POST /api/analyze)
//
// No secrets, no cookies, no auth in v1: the API is a public record of analyses
// the browser already produced. See README for what v2 would add.

import { ApiError, LIMITS, VERSION, buildAnalysis, sha256Hex, toDetail, toSummary } from "./analysis.js";
import { getAnalysis, getSentences, getStats, insertAnalysis, listAnalyses, ping } from "./db.js";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

const JSON_HEADERS = {
  ...CORS,
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), { status, headers: JSON_HEADERS });
}

function fail(status, code, message, extra = {}) {
  return json({ error: { code, message, ...extra } }, status);
}

function parseLimit(value) {
  if (value === null || value === "") return LIMITS.listLimitDefault;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > LIMITS.listLimit) {
    throw new ApiError(422, "invalid_limit", `limit must be an integer between 1 and ${LIMITS.listLimit}`);
  }
  return n;
}

function readBefore(value) {
  if (!value) return null;
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new ApiError(422, "invalid_before", "before must be an ISO 8601 timestamp");
  return new Date(t).toISOString();
}

async function readJsonBody(request) {
  const raw = await request.text();
  if (raw.length > LIMITS.bodyBytes) {
    throw new ApiError(413, "body_too_large", `body must stay under ${LIMITS.bodyBytes} bytes`);
  }
  if (!raw.trim()) throw new ApiError(400, "invalid_body", "body must be a JSON object");
  try {
    return JSON.parse(raw);
  } catch {
    throw new ApiError(400, "invalid_json", "body is not valid JSON");
  }
}

async function handleCreate(request, env) {
  const body = await readJsonBody(request);
  const { record, sentences } = buildAnalysis(body);

  record.id = crypto.randomUUID();
  record.created_at = new Date().toISOString();
  record.text_sha256 = await sha256Hex(record.text);

  await insertAnalysis(env.DB, record, sentences);

  const stored = await getAnalysis(env.DB, record.id);
  const saved = toSummary(stored || { ...record, text: record.text });

  return json(
    {
      ...saved,
      text_sha256: record.text_sha256,
      stored: true,
      endpoints: { self: `/api/analyses/${record.id}`, stats: "/api/stats" },
    },
    201
  );
}

async function handleList(url, env) {
  const limit = parseLimit(url.searchParams.get("limit"));
  const before = readBefore(url.searchParams.get("before"));
  const rows = await listAnalyses(env.DB, { limit, before });
  return json({
    count: rows.length,
    limit,
    before,
    next_before: rows.length === limit ? rows[rows.length - 1].created_at : null,
    analyses: rows.map((row) => toSummary(row)),
  });
}

async function handleDetail(id, env) {
  const row = await getAnalysis(env.DB, id);
  if (!row) return fail(404, "not_found", `no analysis with id ${id}`);
  const sentences = await getSentences(env.DB, id);
  return json(toDetail(row, sentences));
}

async function handleHealth(env) {
  let db = "ok";
  try {
    await ping(env.DB);
  } catch (e) {
    db = "error";
  }
  return json({
    ok: db === "ok",
    service: "mizan-api",
    version: VERSION,
    database: db,
    time: new Date().toISOString(),
  }, db === "ok" ? 200 : 503);
}

function routeIndex() {
  return json({
    service: "mizan-api",
    version: VERSION,
    docs: "https://github.com/hakimhager35-svg/mizan-api",
    endpoints: [
      { method: "GET", path: "/api/health", description: "liveness and database check" },
      { method: "GET", path: "/api/stats", description: "totals, averages and distributions" },
      { method: "GET", path: "/api/analyses?limit=10&before=ISO", description: "recent analyses, newest first" },
      { method: "GET", path: "/api/analyses/:id", description: "one analysis with sentence rows" },
      { method: "POST", path: "/api/analyses", description: "store one analysis" },
    ],
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    try {
      if (path === "/api" || path === "/api/") {
        if (method !== "GET") return fail(405, "method_not_allowed", "use GET");
        return routeIndex();
      }

      if (path === "/api/health") {
        if (method !== "GET") return fail(405, "method_not_allowed", "use GET");
        return await handleHealth(env);
      }

      if (path === "/api/stats") {
        if (method !== "GET") return fail(405, "method_not_allowed", "use GET");
        return json({ ...(await getStats(env.DB)), generated_at: new Date().toISOString() });
      }

      if (path === "/api/analyses" || path === "/api/analyze") {
        if (method === "POST") return await handleCreate(request, env);
        if (method === "GET") return await handleList(url, env);
        return fail(405, "method_not_allowed", "use GET or POST");
      }

      const match = path.match(/^\/api\/analyses\/([A-Za-z0-9-]{8,64})$/);
      if (match) {
        if (method !== "GET") return fail(405, "method_not_allowed", "use GET");
        return await handleDetail(match[1], env);
      }

      if (path === "/" || path === "/index.html") {
        if (method !== "GET") return fail(405, "method_not_allowed", "use GET");
        return await renderDashboard(env);
      }

      return fail(404, "not_found", `no route for ${method} ${url.pathname}`);
    } catch (error) {
      if (error instanceof ApiError) return fail(error.status, error.code, error.message);
      console.error("unhandled", error && error.stack ? error.stack : String(error));
      return fail(500, "internal_error", "something broke on the server");
    }
  },
};

// ---------- dashboard ----------

const esc = (value) =>
  String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const shortTime = (iso) => (iso ? String(iso).replace("T", " ").slice(0, 16) + " UTC" : "");

function verdictColour(verdict) {
  if (verdict === "balanced") return "#2f7d4f";
  if (verdict === "warm" || verdict === "mixed") return "#b4762a";
  return "#a63d2f";
}

async function renderDashboard(env) {
  let stats = null;
  let recent = [];
  let dbError = null;
  try {
    stats = await getStats(env.DB);
    recent = (await listAnalyses(env.DB, { limit: 10 })).map((row) => toSummary(row, { previewChars: 90 }));
  } catch (e) {
    dbError = e && e.message ? e.message : "database error";
  }

  const cards = stats
    ? [
        ["Analyses", stats.analyses],
        ["Last 24h", stats.last_24h],
        ["Words analysed", stats.words.toLocaleString("en-US")],
        ["Avg information", stats.averages.info + "%"],
        ["Avg confidence", stats.averages.confidence + "%"],
        ["Emotional sentences", stats.emotional_sentences],
      ]
    : [];

  const verdicts = stats ? Object.entries(stats.by_verdict) : [];
  const verdictTotal = verdicts.reduce((a, [, n]) => a + n, 0) || 1;

  const rows = recent
    .map(
      (r) => `<tr>
        <td class="muted">${esc(shortTime(r.created_at))}</td>
        <td><span class="pill" style="color:${verdictColour(r.verdict)}">${esc(r.verdict)}</span></td>
        <td class="num">${esc(r.shares.info)}%</td>
        <td class="num">${esc(r.words)}</td>
        <td class="prev">${esc(r.preview)}</td>
      </tr>`
    )
    .join("");

  const body = dbError
    ? `<div class="card error"><strong>Database error</strong><p>${esc(dbError)}</p></div>`
    : `
      <section class="grid">
        ${cards.map(([label, value]) => `<div class="card stat"><span class="label">${esc(label)}</span><span class="value">${esc(value)}</span></div>`).join("")}
      </section>

      <section class="card">
        <h2>Verdict mix</h2>
        ${verdicts.length
          ? verdicts
              .map(
                ([name, n]) => `<div class="bar-row">
                  <span class="bar-name">${esc(name)}</span>
                  <div class="bar"><div style="width:${Math.round((n / verdictTotal) * 100)}%;background:${verdictColour(name)}"></div></div>
                  <span class="bar-num">${esc(n)}</span>
                </div>`
              )
              .join("")
          : `<p class="muted">No analyses stored yet.</p>`}
      </section>

      <section class="card">
        <h2>Latest analyses</h2>
        ${recent.length
          ? `<table><thead><tr><th>When</th><th>Verdict</th><th class="num">Info</th><th class="num">Words</th><th>Preview</th></tr></thead><tbody>${rows}</tbody></table>`
          : `<p class="muted">Nothing stored yet. Run one analysis in the web app and it lands here.</p>`}
      </section>`;

  const html = `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Mizan API</title>
<style>
  :root { color-scheme: dark; --bg:#07080d; --card:#101219; --line:#1e2230; --text:#e8ecf5; --muted:#8b93a7; --accent:#6f8cff; }
  * { box-sizing: border-box; }
  body { margin:0; background:radial-gradient(1200px 600px at 50% -10%, #131a34 0%, var(--bg) 60%); color:var(--text);
         font:15px/1.55 ui-sans-serif, system-ui, "Segoe UI", Inter, Arial, sans-serif; padding:32px 20px 64px; }
  main { max-width:960px; margin:0 auto; }
  header { display:flex; align-items:baseline; gap:12px; flex-wrap:wrap; margin-bottom:22px; }
  h1 { font-size:22px; margin:0; letter-spacing:.2px; }
  .ver { color:var(--muted); font-size:13px; border:1px solid var(--line); border-radius:999px; padding:2px 9px; }
  h2 { font-size:14px; text-transform:uppercase; letter-spacing:.09em; color:var(--muted); margin:0 0 14px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:18px 20px; margin-bottom:16px; }
  .card.error { border-color:#5a2530; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(140px, 1fr)); gap:12px; margin-bottom:16px; }
  .stat { display:flex; flex-direction:column; gap:6px; margin:0; }
  .stat .label { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.07em; }
  .stat .value { font-size:24px; font-weight:700; font-variant-numeric:tabular-nums; }
  table { width:100%; border-collapse:collapse; font-size:14px; }
  th { text-align:left; color:var(--muted); font-weight:600; font-size:12px; text-transform:uppercase; letter-spacing:.06em; padding-bottom:8px; border-bottom:1px solid var(--line); }
  td { padding:9px 8px 9px 0; border-bottom:1px solid #161a24; vertical-align:top; }
  td.num, th.num { text-align:right; font-variant-numeric:tabular-nums; }
  td.prev { color:#c7cddd; }
  .muted { color:var(--muted); }
  .pill { font-weight:600; }
  .bar-row { display:flex; align-items:center; gap:12px; margin-bottom:8px; font-size:13px; }
  .bar-name { width:90px; color:var(--muted); }
  .bar { flex:1; height:8px; background:#171b26; border-radius:99px; overflow:hidden; }
  .bar > div { height:100%; border-radius:99px; }
  .bar-num { width:40px; text-align:right; font-variant-numeric:tabular-nums; }
  code { background:#171b26; border:1px solid var(--line); border-radius:6px; padding:1px 6px; font-size:13px; }
  .ep { display:flex; gap:10px; font-size:13px; margin-bottom:7px; flex-wrap:wrap; }
  .ep b { color:var(--accent); font-weight:600; width:44px; display:inline-block; }
  footer { color:var(--muted); font-size:12px; margin-top:26px; }
  a { color:var(--accent); }
</style>
</head>
<body>
<main>
  <header>
    <h1>Mizan API</h1>
    <span class="ver">v${esc(VERSION)}</span>
    <span class="ver">${dbError ? "database down" : "database ok"}</span>
  </header>

  ${body}

  <section class="card">
    <h2>Endpoints</h2>
    <div class="ep"><b>GET</b> <code>/api/health</code> <span class="muted">liveness + database check</span></div>
    <div class="ep"><b>GET</b> <code>/api/stats</code> <span class="muted">totals, averages, distributions</span></div>
    <div class="ep"><b>GET</b> <code>/api/analyses?limit=10</code> <span class="muted">newest first</span></div>
    <div class="ep"><b>GET</b> <code>/api/analyses/:id</code> <span class="muted">one analysis with sentences</span></div>
    <div class="ep"><b>POST</b> <code>/api/analyses</code> <span class="muted">store one analysis</span></div>
  </section>

  <footer>Mizan · Content Analysis API · Cloudflare Workers + D1</footer>
</main>
</body>
</html>`;

  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...CORS },
  });
}
