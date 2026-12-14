import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

export function createPool(url: string) {
  return new pg.Pool({ connectionString: url, max: 10 });
}

/** Apply every .sql file in migrations/ in name order. Files must be idempotent. */
export async function migrate(pool: pg.Pool) {
  const dir = join(import.meta.dirname, "..", "migrations");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) {
    await pool.query(await readFile(join(dir, f), "utf8"));
  }
}

export async function fetchBoard(pool: pg.Pool, name: string): Promise<Uint8Array | null> {
  const { rows } = await pool.query<{ data: Buffer }>(
    "SELECT data FROM board_documents WHERE name = $1",
    [name],
  );
  return rows[0] ? new Uint8Array(rows[0].data) : null;
}

export async function storeBoard(pool: pg.Pool, name: string, state: Uint8Array) {
  await pool.query(
    `INSERT INTO board_documents (name, data) VALUES ($1, $2)
     ON CONFLICT (name) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
    [name, Buffer.from(state)],
  );
}
