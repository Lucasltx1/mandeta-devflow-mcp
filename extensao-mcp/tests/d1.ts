// Minimal D1 stand-in over node:sqlite, applying the real migrations, for the
// statement shapes the Worker uses: prepare().bind().first/all/run and batch().
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

type Value = string | number | null;

class FakeStatement {
  readonly db: DatabaseSync;
  readonly sql: string;
  readonly params: Value[];

  constructor(db: DatabaseSync, sql: string, params: Value[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...params: Value[]): FakeStatement {
    return new FakeStatement(this.db, this.sql, params);
  }

  async first<T>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...this.params) as T | undefined) ?? null;
  }

  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...this.params) as T[] };
  }

  async run(): Promise<{ meta: { changes: number } }> {
    return { meta: { changes: Number(this.db.prepare(this.sql).run(...this.params).changes) } };
  }
}

export class FakeD1 {
  readonly db = new DatabaseSync(":memory:");

  constructor() {
    const dir = new URL("../migrations/", import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      this.db.exec(readFileSync(new URL(file, dir), "utf8"));
    }
  }

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this.db, sql);
  }

  // D1 runs a batch as one transaction: every statement or none.
  async batch(statements: FakeStatement[]) {
    this.db.exec("BEGIN");
    try {
      const results = statements.map((s) => {
        const statement = s.db.prepare(s.sql);
        if (statement.columns().length) {
          return { results: statement.all(...s.params), meta: { changes: 0 } };
        }
        return { results: [], meta: { changes: Number(statement.run(...s.params).changes) } };
      });
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
