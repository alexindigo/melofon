// Writes a database made by a released version, with rows in every table:
//   git archive v0.5.5 | tar x -C .test-tmp/v0.5.5
//   deno run --allow-all --config .test-tmp/v0.5.5/deno.json \
//     tests/fixtures/releases/generate.ts .test-tmp/v0.5.5 v0.5.5 [killed]
// With `killed`, the files are taken as a SIGKILL right after the last write
// would leave them, instead of after a clean stop. `killed v0.5.4` upgrades
// that version's fixture first, instead of a new install.
import { gunzipSync, gzipSync } from 'node:zlib';

const [tree, version, killed, from] = Deno.args;
const fixtures = 'tests/fixtures/releases';
const root = await Deno.realPath(tree);
const { openStore } = await import(`file://${root}/src/store/index.ts`);
const { engineForTesting } = await import(
  `file://${root}/src/store/engine.ts`
);

interface Column {
  name: string;
  type: string;
  value: string | null;
}

/** Filled by the release itself on first start. */
const seeded = ['migrations', 'hats', 'catalog_revision'];

function literal(table: string, { name, type }: Column, row: number): string {
  const text = `${table} ${name} ${row}`;
  if (type.endsWith('[]')) return `['${text} a', '${text} b']`;
  if (type.startsWith('TIMESTAMP')) {
    return `TIMESTAMP '2026-01-0${row} 03:04:05'`;
  }
  if (type === 'BOOLEAN') return 'true';
  if (type === 'JSON') return `'{"note": "${text}"}'`;
  if (type === 'VARCHAR') return `'${text}'`;
  // Clear of the ids which the release has already used itself.
  return String(10 + row);
}

const dir = await Deno.makeTempDir({ prefix: 'melofon-release-' });
if (from) {
  await Deno.writeFile(
    `${dir}/melofon.duckdb`,
    gunzipSync(await Deno.readFile(`${fixtures}/${from}.duckdb.gz`)),
  );
}
const store = await openStore(dir);
await engineForTesting(store).exclusive(async (
  // deno-lint-ignore no-explicit-any
  q: any,
) => {
  const tables = await q.all(
    'SELECT table_name AS name FROM duckdb_tables() ORDER BY table_name',
  );
  for (const { name: table } of tables) {
    if (seeded.includes(table)) continue;
    const columns: Column[] = await q.all(
      `SELECT column_name AS name, data_type AS type, column_default AS value
        FROM duckdb_columns() WHERE table_name = '${table}' ORDER BY column_index`,
    );
    const checks = (await q.all(
      `SELECT constraint_text AS text FROM duckdb_constraints()
        WHERE table_name = '${table}' AND constraint_type = 'CHECK'`,
    )).map((row: { text: string }) => row.text);
    // Sequences number their own rows, as they do for the release's writers.
    const written = columns.filter((column) =>
      !column.value?.includes('nextval')
    );
    const rows = from || checks.some((check: string) =>
        /\bid = 1\b/.test(check)
      )
      ? []
      : [1, 2];
    for (const row of rows) {
      const values = written.map((column) => {
        const allowed = checks.find((check: string) =>
          new RegExp(`\\b${column.name}"? IN \\(`).test(check)
        )?.match(/'([^']+)'/)?.[1];
        if (allowed) return `'${allowed}'`;
        if (column.name === 'role') return row === 1 ? "'admin'" : "'user'";
        if (column.name === 'is_default') return 'false';
        return literal(table, column, row);
      });
      await q.run(
        `INSERT INTO ${table} (${
          written.map((column) => `"${column.name}"`).join(', ')
        }) VALUES (${values.join(', ')})`,
      );
    }
  }
});
if (killed) await store.players.create('Kitchen');
else await store.close();
const out = `${fixtures}/${from ? `${from}-to-` : ''}${version}${
  killed ? '-killed' : ''
}`;
for (const suffix of ['', '.wal']) {
  try {
    const bytes = await Deno.readFile(`${dir}/melofon.duckdb${suffix}`);
    await Deno.writeFile(
      `${out}.duckdb${suffix}.gz`,
      gzipSync(bytes, { level: 9 }),
    );
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}
if (killed) await store.close();
await Deno.remove(dir, { recursive: true });
Deno.exit(0);
