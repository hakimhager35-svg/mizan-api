// A tiny stand-in for the Cloudflare D1 binding, backed by node:sqlite.
// It implements only the subset of the D1 API the Worker uses:
// prepare().bind().all()/.first()/.run() and batch().
// This lets the whole Worker be tested offline, with real SQL and the real schema.

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

class Statement {
  constructor(db, sql, params) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new Statement(this.db, this.sql, params);
  }

  async all() {
    const results = this.db.prepare(this.sql).all(...this.params);
    return { results, success: true, meta: {} };
  }

  async first() {
    const row = this.db.prepare(this.sql).get(...this.params);
    return row === undefined ? null : row;
  }

  async run() {
    const info = this.db.prepare(this.sql).run(...this.params);
    return {
      success: true,
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
    };
  }
}

export class FakeD1 {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec("PRAGMA foreign_keys = ON");
  }

  /** Apply schema.sql — the same file wrangler sends to the real database. */
  migrate() {
    this.db.exec(readFileSync(join(here, "..", "schema.sql"), "utf8"));
    return this;
  }

  prepare(sql) {
    return new Statement(this.db, sql, []);
  }

  /** D1 runs a batch as one transaction and returns one result per statement. */
  async batch(statements) {
    const out = [];
    this.db.exec("BEGIN");
    try {
      for (const statement of statements) {
        const hasRows = /^\s*select/i.test(statement.sql);
        out.push(hasRows ? await statement.all() : await statement.run());
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return out;
  }

  close() {
    this.db.close();
  }
}
