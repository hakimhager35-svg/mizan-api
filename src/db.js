// Mizan API — all SQL lives here. Every function takes the D1 binding (`env.DB`).

const ANALYSIS_COLUMNS = `id, created_at, lang, text, text_sha256, words, chars, sentences,
  emotional_sentences, measured_sentences, objective, positive, negative, mixed, info, emotion,
  verdict, confidence, windows, coverage, tokens, client_verdict, client_version`;

/** Insert one analysis and its sentence rows atomically. */
export async function insertAnalysis(db, record, sentences) {
  const statements = [
    db
      .prepare(
        `INSERT INTO analyses (id, created_at, lang, text, text_sha256, words, chars, sentences,
           emotional_sentences, measured_sentences, objective, positive, negative, mixed, info, emotion,
           verdict, confidence, windows, coverage, tokens, client_verdict, client_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        record.id, record.created_at, record.lang, record.text, record.text_sha256, record.words,
        record.chars, record.sentences, record.emotional_sentences, record.measured_sentences,
        record.objective, record.positive, record.negative, record.mixed, record.info, record.emotion,
        record.verdict, record.confidence, record.windows, record.coverage, record.tokens,
        record.client_verdict, record.client_version
      ),
  ];

  for (const s of sentences) {
    const p = s.percents;
    statements.push(
      db
        .prepare(
          `INSERT INTO sentences (analysis_id, position, text, objective, positive, negative, mixed)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(record.id, s.position, s.text, p ? p.objective : null, p ? p.positive : null, p ? p.negative : null, p ? p.mixed : null)
    );
  }

  await db.batch(statements);
  return record.id;
}

/** Newest first. `before` is an ISO timestamp for keyset pagination. */
export async function listAnalyses(db, { limit = 10, before = null } = {}) {
  const sql = before
    ? `SELECT ${ANALYSIS_COLUMNS} FROM analyses WHERE created_at < ? ORDER BY created_at DESC, id DESC LIMIT ?`
    : `SELECT ${ANALYSIS_COLUMNS} FROM analyses ORDER BY created_at DESC, id DESC LIMIT ?`;
  const stmt = db.prepare(sql);
  const { results } = before ? await stmt.bind(before, limit).all() : await stmt.bind(limit).all();
  return results || [];
}

export async function getAnalysis(db, id) {
  const row = await db.prepare(`SELECT ${ANALYSIS_COLUMNS} FROM analyses WHERE id = ?`).bind(id).first();
  return row || null;
}

export async function getSentences(db, id) {
  const { results } = await db
    .prepare(`SELECT position, text, objective, positive, negative, mixed FROM sentences WHERE analysis_id = ? ORDER BY position ASC`)
    .bind(id)
    .all();
  return results || [];
}

export async function countAnalyses(db) {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM analyses`).first();
  return row ? row.n : 0;
}

/** Totals, 24h activity, and the two groupings the dashboard shows — three statements, one batch. */
export async function getStats(db) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const [totals, byVerdict, byLang] = await db.batch([
    db
      .prepare(
        `SELECT COUNT(*) AS analyses,
                COALESCE(SUM(words), 0) AS words,
                COALESCE(SUM(sentences), 0) AS sentences,
                COALESCE(SUM(emotional_sentences), 0) AS emotional_sentences,
                COALESCE(AVG(info), 0) AS avg_info,
                COALESCE(AVG(emotion), 0) AS avg_emotion,
                COALESCE(AVG(confidence), 0) AS avg_confidence,
                COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS last_24h
         FROM analyses`
      )
      .bind(since),
    db.prepare(`SELECT verdict, COUNT(*) AS n FROM analyses GROUP BY verdict ORDER BY n DESC`),
    db.prepare(`SELECT lang, COUNT(*) AS n FROM analyses GROUP BY lang ORDER BY n DESC`),
  ]);

  const t = (totals.results && totals.results[0]) || {};
  const round = (v, d = 1) => Math.round(Number(v || 0) * 10 ** d) / 10 ** d;

  return {
    analyses: Number(t.analyses || 0),
    words: Number(t.words || 0),
    sentences: Number(t.sentences || 0),
    emotional_sentences: Number(t.emotional_sentences || 0),
    last_24h: Number(t.last_24h || 0),
    averages: {
      info: round(t.avg_info),
      emotion: round(t.avg_emotion),
      confidence: round(t.avg_confidence),
    },
    by_verdict: Object.fromEntries((byVerdict.results || []).map((r) => [r.verdict, Number(r.n)])),
    by_language: Object.fromEntries((byLang.results || []).map((r) => [r.lang, Number(r.n)])),
  };
}

export async function ping(db) {
  const row = await db.prepare(`SELECT 1 AS ok`).first();
  return Boolean(row && row.ok === 1);
}
