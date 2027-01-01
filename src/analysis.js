// Mizan API — payload validation and server-side derivation.
//
// The sentiment model runs in the browser (ONNX, int8). This module owns
// everything the server decides: input limits, normalisation of the shares,
// the verdict rule, and the text metrics that are computed from the raw text.

export const VERSION = "1.0.0";

export const LIMITS = {
  bodyBytes: 64 * 1024,
  textChars: 20000,
  sentences: 60,
  sentenceChars: 400,
  listLimit: 50,
  listLimitDefault: 10,
};

export const LABELS = ["objective", "positive", "negative", "mixed"];
export const LANGS = ["ar", "en"];

// Same thresholds the web app uses, so the server and the UI cannot drift.
export const THRESHOLDS = { balanced: 55, warm: 35, mixedDominant: 50 };

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Text metrics the server computes itself, independent of the client. */
export function textMetrics(text) {
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  const sentences = splitSentences(text).length;
  const digits = (text.match(/[0-9\u0660-\u0669]/g) || []).length;
  return { words, sentences, chars: text.length, hasNumbers: digits > 0 };
}

/** Same sentence splitter as the web app: punctuation in both languages, plus line breaks. */
export function splitSentences(text) {
  const rough = text
    .replace(/\r/g, "")
    .split(/(?<=[.!?؟।…])\s+|\n+/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const out = [];
  for (const chunk of rough) {
    if (chunk.length <= 260) {
      out.push(chunk);
      continue;
    }
    let rest = chunk;
    while (rest.length > 260) {
      let cut = rest.lastIndexOf(" ", 220);
      if (cut < 80) cut = 220;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
  }
  return out;
}

/** The verdict rule, in one place, on the server. */
export function verdictFor(percents) {
  if (percents.mixed >= THRESHOLDS.mixedDominant) return "mixed";
  if (percents.objective >= THRESHOLDS.balanced) return "balanced";
  if (percents.objective >= THRESHOLDS.warm) return "warm";
  return "emotional";
}

function readPercent(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ApiError(422, "invalid_result", `result.percents.${label} must be a number`);
  }
  if (value < 0 || value > 100) {
    throw new ApiError(422, "invalid_result", `result.percents.${label} must be between 0 and 100`);
  }
  return value;
}

/**
 * Turn four raw shares into integers that sum to exactly 100 (largest remainder),
 * so every row in the database is comparable and stats can be averaged safely.
 */
export function normalizePercents(input) {
  if (!isPlainObject(input)) {
    throw new ApiError(422, "invalid_result", "result.percents must be an object");
  }
  const raw = {};
  for (const label of LABELS) raw[label] = readPercent(input[label], label);
  const total = LABELS.reduce((a, l) => a + raw[l], 0);
  if (total <= 0) {
    throw new ApiError(422, "invalid_result", "result.percents must not all be zero");
  }
  const scaled = {};
  for (const label of LABELS) scaled[label] = (raw[label] * 100) / total;
  const floors = {};
  let used = 0;
  for (const label of LABELS) {
    floors[label] = Math.floor(scaled[label]);
    used += floors[label];
  }
  let rest = 100 - used;
  LABELS.slice()
    .sort((a, b) => scaled[b] - floors[b] - (scaled[a] - floors[a]))
    .forEach((label) => {
      if (rest > 0) {
        floors[label] += 1;
        rest -= 1;
      }
    });
  return floors;
}

function readSentences(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new ApiError(422, "invalid_result", "result.sentences must be an array");
  if (input.length > LIMITS.sentences) {
    throw new ApiError(422, "too_many_sentences", `at most ${LIMITS.sentences} sentences per analysis`);
  }
  return input.map((row, i) => {
    if (!isPlainObject(row) || typeof row.text !== "string" || !row.text.trim()) {
      throw new ApiError(422, "invalid_result", `result.sentences[${i}].text must be a non-empty string`);
    }
    if (row.text.length > LIMITS.sentenceChars) {
      throw new ApiError(422, "invalid_result", `result.sentences[${i}].text is longer than ${LIMITS.sentenceChars} characters`);
    }
    const percents = row.percents === undefined || row.percents === null ? null : normalizePercents(row.percents);
    return { position: i, text: row.text.trim(), percents };
  });
}

function readInt(value, label, { min = 0, max = 100000, fallback = 0 } = {}) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ApiError(422, "invalid_result", `result.${label} must be a number`);
  }
  const n = Math.round(value);
  if (n < min || n > max) throw new ApiError(422, "invalid_result", `result.${label} must be between ${min} and ${max}`);
  return n;
}

/**
 * Validate a POST body and build the row the database will store.
 * Returns { record, sentences } — pure, no I/O, so it is easy to test.
 */
export function buildAnalysis(body) {
  if (!isPlainObject(body)) throw new ApiError(400, "invalid_body", "body must be a JSON object");

  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) throw new ApiError(422, "empty_text", "text is required");
  if (text.length > LIMITS.textChars) {
    throw new ApiError(422, "text_too_long", `text is longer than ${LIMITS.textChars} characters`);
  }

  const lang = body.lang === undefined ? "ar" : body.lang;
  if (!LANGS.includes(lang)) throw new ApiError(422, "invalid_lang", `lang must be one of ${LANGS.join(", ")}`);

  const result = body.result;
  if (!isPlainObject(result)) throw new ApiError(422, "missing_result", "result is required (the client-side model output)");

  const percents = normalizePercents(result.percents);
  const sentences = readSentences(result.sentences);
  const metrics = textMetrics(text);

  const info = percents.objective;
  const emotion = percents.positive + percents.negative;

  const emotionalSentences = sentences.filter((s) => s.percents && s.percents.objective < THRESHOLDS.warm).length;
  const measured = sentences.filter((s) => s.percents).length;

  const record = {
    lang,
    text,
    words: metrics.words,
    chars: metrics.chars,
    sentences: Math.max(metrics.sentences, sentences.length),
    emotional_sentences: emotionalSentences,
    measured_sentences: measured,
    objective: percents.objective,
    positive: percents.positive,
    negative: percents.negative,
    mixed: percents.mixed,
    info,
    emotion,
    verdict: verdictFor(percents),
    confidence: readInt(result.confidence, "confidence", { min: 0, max: 100, fallback: Math.max(percents.objective, percents.positive, percents.negative, percents.mixed) }),
    windows: readInt(result.windows, "windows", { min: 0, max: 200 }),
    coverage: readInt(result.coverage, "coverage", { min: 0, max: 100, fallback: 100 }),
    tokens: readInt(result.tokens, "tokens", { min: 0, max: 200000 }),
    client_verdict: typeof result.verdict === "string" ? result.verdict.slice(0, 20) : null,
    client_version: typeof body.clientVersion === "string" ? body.clientVersion.slice(0, 40) : null,
  };

  return { record, sentences };
}

/** Short, safe summary of a stored row for list endpoints. */
export function toSummary(row, { previewChars = 160 } = {}) {
  const preview = row.text.length > previewChars ? row.text.slice(0, previewChars) + "…" : row.text;
  return {
    id: row.id,
    created_at: row.created_at,
    lang: row.lang,
    preview,
    words: row.words,
    sentences: row.sentences,
    emotional_sentences: row.emotional_sentences,
    shares: { info: row.info, emotion: row.emotion, mixed: row.mixed },
    percents: { objective: row.objective, positive: row.positive, negative: row.negative, mixed: row.mixed },
    verdict: row.verdict,
    confidence: row.confidence,
    windows: row.windows,
    coverage: row.coverage,
    tokens: row.tokens,
  };
}

export function toDetail(row, sentences) {
  const { preview, ...summary } = toSummary(row);
  return {
    ...summary,
    text: row.text,
    sentences: sentences.map((s) => ({
      position: s.position,
      text: s.text,
      percents: s.objective === null || s.objective === undefined ? null : {
        objective: s.objective, positive: s.positive, negative: s.negative, mixed: s.mixed,
      },
    })),
    client: { verdict: row.client_verdict, version: row.client_version },
  };
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
