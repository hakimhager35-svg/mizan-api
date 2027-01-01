// End-to-end tests for the Mizan API Worker, run against real SQLite.
// Run with: npm test   (node --experimental-sqlite --test test/)

import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import { buildAnalysis, normalizePercents, verdictFor, textMetrics } from "../src/analysis.js";
import { FakeD1 } from "./d1.mjs";

const ORIGIN = "https://mizan-api.example.workers.dev";

function freshEnv() {
  const db = new FakeD1().migrate();
  return { env: { DB: db }, db };
}

function call(env, path, init = {}) {
  return worker.fetch(new Request(ORIGIN + path, init), env);
}

function postJson(env, path, body) {
  return call(env, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const ARABIC_TEXT =
  "افتتح المعرض أبوابه يوم الخميس في تمام السادسة مساء، ويستمر حتى نهاية الشهر. " +
  "أنا شخصيا كنت متحمسة جدا للمعرض، والأعمال اللي فيه حسستني بفخر كبير. " +
  "بس للأسف التنظيم كان متعب، والزحمة خلت التجربة مرهقة في الآخر.";

function sampleBody(overrides = {}) {
  return {
    text: ARABIC_TEXT,
    lang: "ar",
    clientVersion: "web-1.0",
    result: {
      percents: { objective: 52, positive: 20, negative: 18, mixed: 10 },
      verdict: "warm",
      confidence: 52,
      windows: 2,
      coverage: 100,
      tokens: 61,
      sentences: [
        { text: "افتتح المعرض أبوابه يوم الخميس في تمام السادسة مساء، ويستمر حتى نهاية الشهر.", percents: { objective: 71, positive: 12, negative: 9, mixed: 8 } },
        { text: "أنا شخصيا كنت متحمسة جدا للمعرض، والأعمال اللي فيه حسستني بفخر كبير.", percents: { objective: 14, positive: 70, negative: 8, mixed: 8 } },
        { text: "بس للأسف التنظيم كان متعب، والزحمة خلت التجربة مرهقة في الآخر.", percents: { objective: 30, positive: 6, negative: 56, mixed: 8 } },
      ],
    },
    ...overrides,
  };
}

// ---------- pure logic ----------

test("normalizePercents keeps shares that already sum to 100", () => {
  assert.deepEqual(normalizePercents({ objective: 55, positive: 20, negative: 15, mixed: 10 }), {
    objective: 55, positive: 20, negative: 15, mixed: 10,
  });
});

test("normalizePercents rescales shares that do not sum to 100", () => {
  const out = normalizePercents({ objective: 0.5, positive: 0.2, negative: 0.2, mixed: 0.1 });
  assert.equal(out.objective + out.positive + out.negative + out.mixed, 100);
  assert.equal(out.objective, 50);
});

test("verdictFor follows the app's thresholds", () => {
  assert.equal(verdictFor({ objective: 60, positive: 20, negative: 10, mixed: 10 }), "balanced");
  assert.equal(verdictFor({ objective: 40, positive: 30, negative: 20, mixed: 10 }), "warm");
  assert.equal(verdictFor({ objective: 20, positive: 40, negative: 30, mixed: 10 }), "emotional");
  assert.equal(verdictFor({ objective: 30, positive: 10, negative: 10, mixed: 50 }), "mixed");
});

test("textMetrics counts words, sentences and digits", () => {
  const m = textMetrics("سعر التذكرة 150 جنيه. الدخول مجاني!");
  assert.equal(m.words, 6);
  assert.equal(m.sentences, 2);
  assert.equal(m.hasNumbers, true);
});

test("buildAnalysis derives the row from the payload", () => {
  const { record, sentences } = buildAnalysis(sampleBody());
  assert.equal(record.verdict, "warm");
  assert.equal(record.info, 52);
  assert.equal(record.emotion, 38);
  assert.equal(record.sentences, 3);
  assert.equal(record.emotional_sentences, 2); // 14% and 30% are under the 35% line
  assert.equal(sentences.length, 3);
  assert.equal(sentences[0].position, 0);
});

test("buildAnalysis rejects an empty text", () => {
  assert.throws(() => buildAnalysis({ text: "   ", result: { percents: { objective: 100, positive: 0, negative: 0, mixed: 0 } } }), /text is required/);
});

test("buildAnalysis rejects a missing result", () => {
  assert.throws(() => buildAnalysis({ text: "hello" }), /result is required/);
});

// ---------- HTTP ----------

test("GET /api/health reports the database as ok", async () => {
  const { env } = freshEnv();
  const res = await call(env, "/api/health");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.database, "ok");
  assert.equal(body.service, "mizan-api");
});

test("POST /api/analyses stores an analysis and returns 201", async () => {
  const { env, db } = freshEnv();
  const res = await postJson(env, "/api/analyses", sampleBody());
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.stored, true);
  assert.match(body.id, /^[0-9a-f-]{36}$/);
  assert.equal(body.shares.info, 52);
  assert.equal(body.verdict, "warm");
  assert.equal(body.preview.endsWith("…"), true);

  const row = await db.prepare("SELECT COUNT(*) AS n FROM analyses").first();
  assert.equal(row.n, 1);
  const sentences = await db.prepare("SELECT COUNT(*) AS n FROM sentences").first();
  assert.equal(sentences.n, 3);
});

test("POST /api/analyze is an alias of POST /api/analyses", async () => {
  const { env } = freshEnv();
  const res = await postJson(env, "/api/analyze", sampleBody());
  assert.equal(res.status, 201);
});

test("the server decides the verdict even when the client disagrees", async () => {
  const { env } = freshEnv();
  const body = sampleBody();
  body.result.verdict = "balanced"; // a client that lies
  const res = await postJson(env, "/api/analyses", body);
  const saved = await res.json();
  assert.equal(saved.verdict, "warm");
});

test("GET /api/analyses/:id returns the text and the sentence rows", async () => {
  const { env } = freshEnv();
  const created = await (await postJson(env, "/api/analyses", sampleBody())).json();
  const res = await call(env, "/api/analyses/" + created.id);
  assert.equal(res.status, 200);
  const detail = await res.json();
  assert.equal(detail.text, ARABIC_TEXT);
  assert.equal(detail.sentences.length, 3);
  assert.equal(detail.sentences[1].percents.positive, 70);
  assert.equal(detail.client.verdict, "warm");
});

test("GET /api/analyses lists newest first and honours limit", async () => {
  const { env } = freshEnv();
  for (let i = 0; i < 3; i += 1) {
    await postJson(env, "/api/analyses", sampleBody());
  }
  const res = await call(env, "/api/analyses?limit=2");
  const body = await res.json();
  assert.equal(body.count, 2);
  assert.equal(body.analyses.length, 2);
  assert.ok(body.next_before);
});

test("GET /api/stats aggregates what was stored", async () => {
  const { env } = freshEnv();
  await postJson(env, "/api/analyses", sampleBody());
  const body = sampleBody({ lang: "en", text: "The ticket costs 150 EGP. Entry is free for students." });
  body.result.percents = { objective: 80, positive: 10, negative: 5, mixed: 5 };
  body.result.sentences = [];
  await postJson(env, "/api/analyses", body);

  const stats = await (await call(env, "/api/stats")).json();
  assert.equal(stats.analyses, 2);
  assert.equal(stats.last_24h, 2);
  assert.equal(stats.averages.info, 66);
  assert.deepEqual(stats.by_language, { ar: 1, en: 1 });
  assert.equal(stats.by_verdict.balanced, 1);
  assert.equal(stats.by_verdict.warm, 1);
  assert.ok(stats.words > 10);
});

test("validation failures come back as JSON with the right status", async () => {
  const { env } = freshEnv();

  const empty = await postJson(env, "/api/analyses", { text: "", result: {} });
  assert.equal(empty.status, 422);
  assert.equal((await empty.json()).error.code, "empty_text");

  const noResult = await postJson(env, "/api/analyses", { text: "hello" });
  assert.equal(noResult.status, 422);

  const badJson = await postJson(env, "/api/analyses", "{not json");
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error.code, "invalid_json");

  const longText = await postJson(env, "/api/analyses", sampleBody({ text: "x".repeat(20001) }));
  assert.equal(longText.status, 422);
  assert.equal((await longText.json()).error.code, "text_too_long");

  const badLimit = await call(env, "/api/analyses?limit=500");
  assert.equal(badLimit.status, 422);
});

test("unknown routes return 404 JSON", async () => {
  const { env } = freshEnv();
  const res = await call(env, "/api/nope");
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, "not_found");
});

test("CORS preflight is answered for the browser", async () => {
  const { env } = freshEnv();
  const res = await call(env, "/api/analyses", { method: "OPTIONS" });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.match(res.headers.get("access-control-allow-methods"), /POST/);
});

test("the dashboard renders and escapes user text", async () => {
  const { env } = freshEnv();
  const nasty = sampleBody({ text: "<script>alert(1)</script> سعر التذكرة 150 جنيه." });
  nasty.result.sentences = [];
  await postJson(env, "/api/analyses", nasty);

  const res = await call(env, "/");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  const html = await res.text();
  assert.match(html, /Mizan API/);
  assert.ok(!html.includes("<script>alert(1)</script>"), "raw script tag must not reach the page");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "it must be escaped instead");
});

test("the dashboard survives an empty database", async () => {
  const { env } = freshEnv();
  const res = await call(env, "/");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /No analyses stored yet|Nothing stored yet/);
});
