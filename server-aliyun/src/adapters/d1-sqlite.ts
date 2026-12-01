import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';

function toSqlValue(value: unknown): SQLInputValue {
  if (value === undefined) {
    throw new TypeError('D1_TYPE_ERROR: undefined is not supported as a SQL bind value');
  }
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  throw new TypeError(`D1_TYPE_ERROR: unsupported bind parameter type ${typeof value}`);
}

function normalizeRow(row: unknown): Record<string, unknown> {
  if (!row || typeof row !== 'object') return row as Record<string, unknown>;
  return { ...(row as Record<string, unknown>) };
}

function makeMeta(changes = 0, lastRowId = 0, duration = 0) {
  return {
    duration,
    size_after: 0,
    rows_read: 0,
    rows_written: changes,
    last_row_id: Number(lastRowId),
    changed_db: changes > 0,
    changes,
  };
}

class SqliteD1PreparedStatement {
  readonly #db: DatabaseSync;
  readonly #sql: string;
  readonly #params: SQLInputValue[];

  constructor(db: DatabaseSync, sql: string, params: SQLInputValue[] = []) {
    this.#db = db;
    this.#sql = sql;
    this.#params = params;
  }

  bind(...values: unknown[]): SqliteD1PreparedStatement {
    return new SqliteD1PreparedStatement(this.#db, this.#sql, values.map(toSqlValue));
  }

  #prepare(): StatementSync {
    return this.#db.prepare(this.#sql);
  }

  executeInTransaction(): D1Result<Record<string, unknown>> {
    const start = performance.now();
    const stmt = this.#prepare();
    if (stmt.columns().length > 0) {
      const rows = stmt.all(...this.#params).map(normalizeRow);
      return {
        results: rows,
        success: true,
        meta: makeMeta(0, 0, performance.now() - start),
      };
    }
    const info = stmt.run(...this.#params);
    return {
      results: [],
      success: true,
      meta: makeMeta(Number(info.changes ?? 0), Number(info.lastInsertRowid ?? 0), performance.now() - start),
    };
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.#prepare();
    const row = stmt.get(...this.#params) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName !== undefined) {
      if (!(colName in row)) {
        throw new Error(`D1_ERROR: column "${colName}" not found`);
      }
      return row[colName] as T;
    }
    return normalizeRow(row) as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.executeInTransaction() as D1Result<T>;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const start = performance.now();
    const stmt = this.#prepare();
    if (stmt.columns().length > 0) {
      const rows = stmt.all(...this.#params).map(normalizeRow) as T[];
      return {
        results: rows,
        success: true,
        meta: makeMeta(0, 0, performance.now() - start),
      };
    }
    const info = stmt.run(...this.#params);
    return {
      results: [],
      success: true,
      meta: makeMeta(Number(info.changes ?? 0), Number(info.lastInsertRowid ?? 0), performance.now() - start),
    };
  }

  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
    const stmt = this.#prepare();
    const rows = stmt.all(...this.#params) as Record<string, unknown>[];
    const cols = stmt.columns().map((c) => c.name);
    const out: unknown[][] = [];
    if (options?.columnNames) {
      out.push(cols);
    }
    for (const row of rows) {
      out.push(cols.map((col) => row[col]));
    }
    return out as T[];
  }
}

export class SqliteD1Adapter {
  readonly db: DatabaseSync;
  readonly path: string;

  constructor(dbPath: string) {
    this.path = dbPath;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }
  }

  prepare(sql: string): D1PreparedStatement {
    return new SqliteD1PreparedStatement(this.db, sql) as unknown as D1PreparedStatement;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    if (statements.length === 0) return [];
    const results: D1Result<T>[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const stmt of statements) {
        if (!(stmt instanceof SqliteD1PreparedStatement)) {
          throw new TypeError('D1_ERROR: foreign statement passed to batch()');
        }
        results.push(stmt.executeInTransaction() as D1Result<T>);
      }
      this.db.exec('COMMIT');
      return results;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error if transaction already closed
      }
      throw error;
    }
  }

  async exec(sql: string): Promise<D1ExecResult> {
    const start = performance.now();
    this.db.exec(sql);
    return {
      count: 1,
      duration: performance.now() - start,
    };
  }

  async dump(): Promise<ArrayBuffer> {
    throw new Error('D1 dump() is not supported on local SQLite adapter; use file copy or Litestream');
  }

  withSession(): D1Database {
    return this.asD1();
  }

  asD1(): D1Database {
    return this as unknown as D1Database;
  }

  close(): void {
    this.db.close();
  }
}
