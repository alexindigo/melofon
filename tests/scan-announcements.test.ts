// What a scan tells clients about the proposals which it changed.
import { assert, assertEquals } from '@std/assert';
import { proposalNews } from '../src/notify.ts';
import { type Announced, suggestionTest } from './helpers/local-suggestions.ts';
import { tagged } from './helpers/tagged.ts';

suggestionTest(
  'a scan announces its suggestions once, and only when some changed',
  async (f) => {
    await f.embed('eng\0English words');
    await f.write('song.lrc', '[00:01.000]Other words');
    await f.write('cover.jpg', 'one cover');
    await f.write('cover.png', 'another cover');
    await Deno.writeTextFile(`${f.root}/Artist/artist.jpg`, 'one photo');
    await Deno.writeTextFile(`${f.root}/Artist/artist.png`, 'another photo');
    const open = async () => [
      ...await f.suggested('album', f.song.albumId!),
      ...await f.suggested('artist', f.song.artistId!),
      ...await f.suggested(),
    ];
    const announced = async (events: Announced[], ids: string[]) => {
      assertEquals(events.map(({ audience }) => audience), ['admins']);
      assertEquals(events[0].ids?.toSorted(), ids.toSorted());
      return await open();
    };
    const events = await f.scan();
    const all = await open();
    assertEquals(all.length, 6);
    await announced(events, all.map((row) => row.id));
    assertEquals([await f.scan('quick'), await f.scan('full')], [[], []]);

    // The same words with another timing are the same suggestion, changed.
    await f.write('song.lrc', '[00:03.000]Other words');
    const timed = all.find((row) => row.origin.endsWith('.lrc'))!;
    await announced(await f.scan('quick'), [timed.id]);

    // One cover is replaced, and the photos agree now.
    await f.write('cover.png', 'a new cover');
    await Deno.remove(`${f.root}/Artist/artist.png`);
    const changed = await f.scan('quick');
    const before = new Set(all.map((row) => row.id));
    const after = await open();
    const kept = new Set(after.map((row) => row.id));
    assertEquals(after.length, 4);
    await announced(
      changed,
      [
        ...after.filter((row) => !before.has(row.id)),
        ...all.filter((row) => !kept.has(row.id)),
      ].map((row) => row.id),
    );

    // Everything agrees.
    await f.embed('eng\0Other words');
    await Deno.remove(`${f.album}/cover.png`);
    assertEquals(
      await announced(await f.scan('quick'), [...kept]),
      [],
    );
    assertEquals([await f.scan('quick'), await f.scan('full')], [[], []]);
  },
);

suggestionTest('a scan tells of tag fixes in the same event', async (f) => {
  await f.write('cover.jpg', 'one cover');
  await f.write('cover.png', 'another cover');
  for (const name of ['one', 'two']) {
    await tagged(`${f.album}/${name}.mp3`, {
      TIT2: `Artist - ${name}`,
      TPE1: 'Artist',
      TALB: 'Album',
    });
  }
  const events = await f.scan();
  const { rows } = await f.store.candidates.page({ offset: 0, limit: 100 });
  assertEquals(
    rows.map((row) => row.kind).sort(),
    ['cover', 'cover', 'fields', 'fields'],
  );
  assertEquals(events.length, 1);
  assertEquals(
    events[0].ids?.toSorted(),
    rows.map((row) => row.id).sort(),
  );
});

suggestionTest('a scan which stops tells what it has stored', async (f) => {
  await f.write('cover.jpg', 'one cover');
  await f.write('cover.png', 'another cover');
  await f.write('song.txt', 'Some words');
  await f.write('song.lrc', '[00:01.000]Other words');
  const stop = new AbortController();
  const { reconcileLocal } = f.store.candidates;
  f.store.candidates.reconcileLocal = async (...args) => {
    if (args[0] === 'lyrics') stop.abort();
    return await reconcileLocal(...args);
  };
  const events = await f.scan('full', stop.signal);
  assert(stop.signal.aborted);
  const covers = await f.suggested('album', f.song.albumId!);
  assertEquals(covers.length, 2);
  assertEquals(await f.suggested(), []);
  assertEquals(events.map(({ ids }) => ids?.toSorted()), [
    covers.map((row) => row.id).sort(),
  ]);
});

Deno.test('proposal news are told once, at the end, also after a failure', () => {
  const told: unknown[][] = [];
  const emit = (...args: unknown[]) => void told.push(args);
  {
    using news = proposalNews({ emit });
    news.add(['a', 'b']);
    news.add(['b', 'c']);
    assertEquals(told, []);
  }
  const expected = [['proposals'], { proposals: ['a', 'b', 'c'] }, 'admins'];
  assertEquals(told, [expected]);
  {
    using news = proposalNews({ emit });
    news.add([]);
  }
  assertEquals(told, [expected]);
  try {
    using news = proposalNews({ emit });
    news.add(['d']);
    throw new Error('halfway');
  } catch { /* expected */ }
  assertEquals(told[1], [['proposals'], { proposals: ['d'] }, 'admins']);
  // Nobody listens.
  using news = proposalNews();
  news.add(['e']);
});
