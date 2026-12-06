import * as fs from 'node:fs';
import * as path from 'node:path';
import initSqlJs, { SqlJsStatic } from 'sql.js';
import { Db } from './types';

let sqlPromise: Promise<SqlJsStatic> | undefined;

/** Loads the sql.js runtime once. `wasmDir` holds sql-wasm.wasm. */
export function loadSql(wasmDir: string): Promise<SqlJsStatic> {
  sqlPromise ??= initSqlJs({ wasmBinary: fs.readFileSync(path.join(wasmDir, 'sql-wasm.wasm')) as unknown as ArrayBuffer });
  return sqlPromise;
}

export interface OpenDb extends Db { close(): void }

/** Opens a database read-only: the file is read into memory and never written back. */
export function wrap(sql: SqlJsStatic, bytes: Uint8Array): OpenDb {
  const raw = new sql.Database(bytes);
  return {
    all(query, params = []) {
      const stmt = raw.prepare(query);
      try {
        stmt.bind(params as any[]);
        const rows: Record<string, any>[] = [];
        while (stmt.step()) rows.push(stmt.getAsObject());
        return rows;
      } finally {
        stmt.free();
      }
    },
    close() { raw.close(); },
  };
}

export async function openReadOnly(wasmDir: string, file: string): Promise<OpenDb> {
  const sql = await loadSql(wasmDir);
  return wrap(sql, fs.readFileSync(file));
}
