# Mizan API

Backend for **Mizan / Content Analysis** — an Arabic content-analysis web app that scores a post sentence by sentence and reports how much of it is information, emotion, or mixed.

- Web app: https://hakimhager35-svg.github.io/mizan-post/
- API: https://mizan-api.hakimhager35.workers.dev
- Stack: Cloudflare Workers (server) + D1 (SQLite database). No paid services, no secrets in the repo.

## What the backend does

The Arabic BERT model runs in the visitor's browser (ONNX int8, 11.8 MB). The model stays where it is; the backend is the **record of truth** behind it:

1. **Validates** every analysis the browser sends: text length, language, the four model shares, per-sentence rows.
2. **Decides the verdict** itself (`balanced` / `warm` / `emotional` / `mixed`) from the shares, using one rule that lives only on the server. If the browser disagrees, the server wins.
3. **Stores** the analysis and its sentence rows in SQLite.
4. **Serves** history (`/api/analyses`), one record (`/api/analyses/:id`) and aggregate statistics (`/api/stats`).
5. **Renders a small dashboard** at `/` with the stats and the latest analyses.

Why not run the model on the server? Because it would either cost money (GPU inference) or force a different model, and the current numbers were measured on this one. Running inference in the browser keeps the whole thing free and private; the database adds the history and the analytics the app never had. Server-side inference with Workers AI is the natural next step, not a requirement.

## Architecture

```
Browser (GitHub Pages)                     Cloudflare edge
┌───────────────────────────┐              ┌──────────────────────────┐
│ index.html / app.js       │              │  Worker: src/index.js    │
│  · ONNX model (int8)      │  POST /api   │   · router (plain fetch) │
│  · sentence splitting     │  /analyses   │   · analysis.js          │
│  · window scoring         │ ───────────► │     validate + verdict   │
│  · renders the result     │              │   · db.js  (all SQL)     │
│                           │ ◄─────────── │   · HTML dashboard       │
│ api.js (optional)         │   201 saved  └───────────┬──────────────┘
│  · fire-and-forget POST   │                          │
│  · never blocks the UI    │                          ▼
└───────────────────────────┘              ┌──────────────────────────┐
                                           │  D1 (SQLite)             │
                                           │   analyses               │
                                           │   sentences              │
                                           └──────────────────────────┘
```

If the API is unreachable, `api.js` swallows the error and the app behaves exactly as before: the analysis is computed and displayed locally, nothing waits on the network.

## API

Base URL: `https://mizan-api.hakimhager35.workers.dev`

| Method | Path | Description |
| --- | --- | --- |
| GET | `/` | HTML dashboard: totals, verdict mix, latest analyses |
| GET | `/api` | endpoint index |
| GET | `/api/health` | liveness + database check |
| GET | `/api/stats` | totals, averages, 24h activity, verdict and language mix |
| GET | `/api/analyses?limit=10&before=ISO` | recent analyses, newest first |
| GET | `/api/analyses/:id` | one analysis with its sentence rows |
| POST | `/api/analyses` | store one analysis (alias: `/api/analyze`) |

### POST /api/analyses

```bash
curl -X POST https://mizan-api.hakimhager35.workers.dev/api/analyses \
  -H 'content-type: application/json' \
  -d '{
    "text": "افتتح المعرض أبوابه يوم الخميس. أنا كنت متحمسة جدا. بس التنظيم كان متعب.",
    "lang": "ar",
    "result": {
      "percents": { "objective": 52, "positive": 20, "negative": 18, "mixed": 10 },
      "confidence": 52,
      "windows": 2,
      "coverage": 100,
      "tokens": 61,
      "sentences": [
        { "text": "افتتح المعرض أبوابه يوم الخميس.", "percents": { "objective": 71, "positive": 12, "negative": 9, "mixed": 8 } }
      ]
    }
  }'
```

Response `201`:

```json
{
  "id": "7804ed57-5bb1-4ff9-8c43-a714c52db04c",
  "created_at": "2027-01-01T10:49:04.416Z",
  "shares": { "info": 52, "emotion": 38, "mixed": 10 },
  "verdict": "warm",
  "stored": true
}
```

Errors are always JSON: `{ "error": { "code": "text_too_long", "message": "..." } }` with `400` / `413` / `422` / `404` / `405` / `500`.

### Limits

| Field | Limit |
| --- | --- |
| request body | 64 KB |
| `text` | 20,000 characters |
| `sentences` | 60 rows, 400 characters each |
| `limit` (list) | 1–50, default 10 |

## Data model

`analyses` — one row per analysis: the text, a SHA-256 of it, the four normalised shares, the derived `info` (= objective) and `emotion` (= positive + negative), the verdict, confidence, window/coverage/token counts, and what the browser claimed (`client_verdict`) so drift between client and server is visible.

`sentences` — one row per sentence with its own four shares, keyed by `analysis_id` with `ON DELETE CASCADE`.

Why a separate table: a sentence row is a list, not a column. Keeping it normalised means "how many emotional sentences did we see this week" is one `SUM`, and the text is never duplicated.

Indexes: `created_at DESC` (the list endpoint), `verdict` and `lang` (the stats groupings), `(analysis_id, position)` (detail reads).

## Run it locally

```bash
npm install
npx wrangler d1 create mizan-db          # once, prints the database_id
# put that id in wrangler.toml under [[d1_databases]]
npx wrangler d1 execute mizan-db --local --file schema.sql
npm run dev                              # http://127.0.0.1:8787
```

## Tests

```bash
npm test
```

19 tests, no network and no Cloudflare account needed: they import the Worker's `fetch` handler and run it against **real SQLite** through `node:sqlite` (`test/d1.mjs` implements the small part of the D1 API the Worker uses). They cover normalisation, the verdict rule, text metrics, the create → list → detail → stats round trip, validation failures, CORS, 404s, and HTML escaping of user text on the dashboard.

## Deploy

```bash
npx wrangler d1 execute mizan-db --remote --file schema.sql
npx wrangler deploy
```

`wrangler.toml` holds no secrets: one D1 binding, nothing else. The deploy uses your Cloudflare login (or a scoped API token in `CLOUDFLARE_API_TOKEN`, never committed).

## Known limits (and what v2 would add)

- **No auth.** The API is public read/write by design, for a portfolio demo. A real product needs accounts, per-user scoping and an owner-only delete endpoint.
- **No rate limiting.** Cloudflare's own rate-limiting rules are the right place for it; the Worker only caps body size.
- **The text is stored as sent.** A production version needs a retention window and a delete route.
- **No rollup table.** Stats are computed with `AVG`/`COUNT` on the fly. At a few hundred thousand rows a daily rollup table would be the next step.

## Layout

```
src/index.js      router, handlers, CORS, HTML dashboard
src/analysis.js   validation, normalisation, verdict rule, text metrics
src/db.js         every SQL statement
schema.sql        D1 schema and indexes
test/             D1 stand-in (node:sqlite) + 19 end-to-end tests
docs/شرح-عربي.md   Arabic walkthrough of each part, for interviews
```

Author: Hager Abd El Hakim
