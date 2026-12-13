import { PGlite } from '@electric-sql/pglite';
import type { Transaction } from '@electric-sql/pglite';
import { numbered } from './db.ts';
import type { Db, Row } from './db.ts';
import { DDL } from './schema.ts';

function wrap(pg: PGlite | Transaction, root?: PGlite): Db {
  return {
    all: async (sql, params = []) => (await pg.query<Row>(numbered(sql), params as any[])).rows,
    tx: (fn) => ('transaction' in pg ? pg.transaction((t) => fn(wrap(t))) as Promise<any> : fn(wrap(pg))),
    exec: async (sql) => void (await pg.exec(sql)),
    close: async () => void (await root?.close()),
  };
}

// Opens a local store, creating the schema on first use. With no directory
// the store lives in memory.
export async function openLocal(dir?: string): Promise<Db> {
  const pg = new PGlite(dir);
  await pg.exec(DDL);
  return wrap(pg, pg);
}
