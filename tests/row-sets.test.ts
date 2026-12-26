import { assertEquals, assertRejects } from '@std/assert';
import { engineForTesting, type Queries } from '../src/store/engine.ts';
import { openStore } from '../src/store/index.ts';
import { idSet, rowSets } from '../src/store/row-sets.ts';

async function inSlot(
  tables: string[],
  work: (
    sets: Awaited<ReturnType<typeof rowSets>>,
    q: Queries,
  ) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: 'row-sets-' });
  const store = await openStore(dir);
  try {
    await engineForTesting(store).exclusive(async (q) =>
      work(await rowSets(q, tables), q)
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test('row sets keep every value exactly, in the order given', async () => {
  await inSlot(['files'], async (sets, q) => {
    const rows = [
      {
        id: `it's "quoted" $1 \\ \u{1F3B5}`,
        path: 'nul \u0000 and\nline',
        bit_rate: 0.1 + 0.2,
        mtime: 2 ** 53 - 1,
        genres: ["it's", 'a, b', ''],
        tag_details: '{"b":1,"a":"\\u0000"}',
        is_video: true,
      },
      {
        id: 'nothing',
        path: '/nothing',
        bit_rate: null,
        mtime: undefined,
        genres: null,
        tag_details: null,
        is_video: false,
      },
      {
        id: 'broken \ud800 text',
        path: '/broken',
        bit_rate: -7.43,
        mtime: 0,
        genres: [],
        tag_details: null,
        is_video: null,
      },
    ];
    await sets.append('files', rows);
    assertEquals(
      await q.all(`SELECT id, path, bit_rate, mtime, genres,
        tag_details::VARCHAR AS tag_details, is_video, has_lyrics FROM files`),
      [
        { ...rows[0], has_lyrics: false },
        { ...rows[1], mtime: null, has_lyrics: false },
        { ...rows[2], id: 'broken \ufffd text', has_lyrics: false },
      ],
    );
    assertEquals(
      await q.all(
        `SELECT id FROM files WHERE id IN (${idSet([rows[0].id, 'unknown'])})`,
      ),
      [{ id: rows[0].id }],
    );
    await sets.append('files', []);
    assertEquals(
      await q.all(`SELECT id FROM files WHERE id IN (${idSet([])})`),
      [],
    );
  });
});

Deno.test('row sets count events in the order given and take computed columns', async () => {
  await inSlot(['album_events'], async (sets, q) => {
    const albums = Array.from({ length: 5000 }, (_, i) => `album ${i}`);
    await sets.append(
      'album_events',
      albums.map((album_id) => ({ album_id, kind: 'moved', candidates: [] })),
      { at: "TIMESTAMP '2020-01-01'" },
    );
    const rows = await q.all<{ album_id: string; year: number }>(
      'SELECT album_id, year("at") AS year FROM album_events ORDER BY seq',
    );
    assertEquals(rows.map((row) => row.album_id), albums);
    assertEquals(new Set(rows.map((row) => row.year)), new Set([2020]));
  });
});

Deno.test('row sets write what differs, add what is missing and leave the rest', async () => {
  await inSlot(['artists'], async (sets, q) => {
    await sets.append('artists', [
      { id: 'a', name: 'A', sort_name: 'kept' },
      { id: 'b', name: 'B', sort_name: 'B' },
      { id: 'other', name: 'Other', sort_name: null },
    ]);
    // Rows with and without a column may come together.
    await sets.upsert('artists', [
      { id: 'a', name: 'A2' },
      { id: 'b', name: 'B', sort_name: null },
      { id: 'c', name: 'C' },
    ]);
    assertEquals(
      await q.all('SELECT id, name, sort_name FROM artists ORDER BY id'),
      [
        { id: 'a', name: 'A2', sort_name: 'kept' },
        { id: 'b', name: 'B', sort_name: null },
        { id: 'c', name: 'C', sort_name: null },
        { id: 'other', name: 'Other', sort_name: null },
      ],
    );
    await sets.stage('staged_artists', 'artists');
    await sets.fill('staged_artists', 'artists', [{ id: 'x', name: 'X' }]);
    await assertRejects(
      () => sets.fill('staged_artists', 'artists', [{ id: 'x', name: 'Y' }]),
      Error,
      'Duplicate key',
    );
  });
});
