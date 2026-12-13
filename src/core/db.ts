// The one seam between the operations and a database. Statements are written
// for Postgres with `?` placeholders. Two adapters exist: PGlite (Postgres in
// process, for local use and tests) and postgres.js (the hosted database).

export type Row = Record<string, any>;

export type Db = {
  all(sql: string, params?: unknown[]): Promise<Row[]>;
  // Runs fn inside one transaction; a throw rolls it back.
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  // Runs several statements with no parameters (the schema).
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
};

// `?` to `$1, $2, ...`. No statement here contains a literal question mark.
export function numbered(sql: string): string {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
}
