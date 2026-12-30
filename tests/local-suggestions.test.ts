// Which lyrics of the files themselves a scan suggests.
import { assert, assertEquals } from '@std/assert';
import { createDecisions } from '../src/decisions.ts';
import {
  createLyrics,
  type LyricsEntry,
  lyricsSidecars,
  sameLyricsVariants,
} from '../src/lyrics.ts';
import { createState } from '../src/state.ts';
import type { Candidate } from '../src/store/candidates.ts';
import { suggestionTest } from './helpers/local-suggestions.ts';

const english: LyricsEntry = {
  language: 'eng',
  synced: true,
  lines: [{ start: 1000, text: 'English words' }, {
    start: 2000,
    text: 'and more',
  }],
};
const german: LyricsEntry = {
  language: 'deu',
  synced: false,
  lines: [{ text: 'Deutsche Worte' }, { text: '' }, { text: 'und mehr' }],
};
const french: LyricsEntry = {
  language: 'fra',
  synced: false,
  lines: [{ text: 'Des mots' }],
};

/** The texts of a suggestion, line by line. */
function texts({ details }: Candidate): string[] {
  const { entry, entries } = details.lyrics as {
    entry?: LyricsEntry;
    entries?: LyricsEntry[];
  };
  return (entries ?? [entry!]).map((entry) =>
    entry.lines.map((line) => line.text).join('|')
  );
}

for (
  const [name, found, indexes] of [
    ['both of two variants', [english, german], undefined],
    ['one of two variants', [english, german], [1]],
    ['two of three variants', [english, german, french], [0, 2]],
    ['all of three variants', [english, german, french], undefined],
  ] as const
) {
  suggestionTest(`${name}, once chosen, never come back`, async (f) => {
    const chosen = found.filter((_, at) =>
      (indexes as readonly number[] | undefined)?.includes(at) ?? true
    );
    const { id } = await f.found([...found]);
    await f.accept(id, indexes && [...indexes]);
    for (const mode of ['quick', 'full'] as const) {
      await f.scan(mode);
      assertEquals((await f.suggested()).map(texts), []);
    }
    assert(sameLyricsVariants(await f.shown(), chosen));
    // Only the files beside the song have them now.
    await f.embed();
    await f.scan();
    assertEquals((await f.suggested()).map(texts), []);
    assert(sameLyricsVariants(await f.shown(), chosen));
    // One file is gone too, and somebody else saved a part in the song.
    await Deno.remove((await lyricsSidecars(f.song.path))[0]);
    await f.embed(
      `deu\0${chosen.at(-1)!.lines.map((line) => line.text).join('\r\n\r\n')}`,
    );
    await f.scan();
    assertEquals((await f.suggested()).map(texts), []);
  });
}

suggestionTest('suggestions of an earlier version are withdrawn', async (f) => {
  await f.accept((await f.found([english, german])).id);
  const lyrics = createLyrics(f.store);
  const all = await lyrics.sources(f.song.path);
  await f.store.candidates.reconcileLocal('lyrics', 'song', [{
    id: f.song.id,
    versions: [english, german].map((entry, at) => ({
      imageHash: `earlier-${at}`,
      imageExt: 'lyrics',
      libraryId: f.song.libraryId,
      origin: f.song.id,
      details: { lyrics: { ...all[at], entry } },
    })),
  }]);
  assertEquals((await f.suggested()).length, 2);
  await f.scan('quick');
  assertEquals(await f.suggested(), []);
});

suggestionTest('choosing the same again suggests nothing', async (f) => {
  const { id } = await f.found([english, german]);
  await f.accept(id);
  await f.accept(id);
  await f.scan();
  assertEquals((await f.suggested()).map(texts), []);
  assert(sameLyricsVariants(await f.shown(), [english, german]));
  // The choice still counts as a whole.
  await f.embed('eng\0Changed words');
  await f.scan();
  assertEquals((await f.suggested()).map(texts), [['Changed words']]);
});

suggestionTest('only the last choice is kept from coming back', async (f) => {
  await f.accept((await f.found([english, german])).id);
  await f.accept((await f.found([french])).id);
  const archived = (await f.suggested()).map((row) => row.id);
  assertEquals(archived.length, 2);
  // Another program puts the earlier ones back.
  await f.embed(
    'eng\0English words\nand more',
    'deu\0Deutsche Worte\n\nund mehr',
  );
  await f.scan();
  assertEquals((await f.news()).map(texts), [
    ['English words|and more', 'Deutsche Worte||und mehr'],
  ]);
});

suggestionTest('one chosen text never comes back either', async (f) => {
  const { id } = await f.found([english]);
  await f.accept(id);
  await f.embed('eng\0Changed by another program');
  await f.scan();
  assertEquals((await f.suggested()).map(texts), [[
    'Changed by another program',
  ]]);
});

suggestionTest(
  'what another program changed after the choice is news as a whole',
  async (f) => {
    await f.accept((await f.found([english, german])).id);
    await f.embed(
      'eng\0Changed words',
      'deu\0Deutsche Worte\n\nund mehr',
    );
    await f.scan();
    const [news, ...others] = await f.suggested();
    assertEquals(others, []);
    assertEquals(texts(news), ['Changed words', 'Deutsche Worte||und mehr']);
    // Taking it keeps the other language, and is a choice like any other.
    await f.accept(news.id);
    await f.scan();
    assertEquals((await f.shown()).map((entry) => entry.language), [
      'eng',
      'deu',
    ]);
    assertEquals(await f.news(), []);
    // What it replaced stays on offer, and nothing that is still there.
    assertEquals((await f.suggested()).map(texts), [[
      'English words|and more',
    ]]);
  },
);

suggestionTest('several languages in one file are no conflict', async (f) => {
  await f.embed('eng\0English words\nand more', 'deu\0Deutsche Worte');
  await f.scan();
  assertEquals(await f.suggested(), []);
  // Nor is a file beside it with a part of them, or with other line breaks.
  await f.write('song.txt', 'Deutsche Worte');
  await f.write('song.lrc', '[00:01.000]English words\n[00:02.000]and more');
  await f.scan();
  assertEquals(await f.suggested(), []);
  await f.write('song.txt', 'English words\r\n\r\n\r\nand more\r\n');
  await f.scan();
  assertEquals(await f.suggested(), []);
});

suggestionTest(
  'the languages of one file are suggested and chosen together',
  async (f) => {
    await f.embed('eng\0English words', 'deu\0Deutsche Worte');
    await f.write('song.txt', 'Other words');
    await f.scan();
    const rows = await f.suggested();
    assertEquals(rows.map(texts), [
      ['English words', 'Deutsche Worte'],
      ['Other words'],
    ]);
    assertEquals(rows.map((row) => row.origin), [
      f.song.id,
      'Artist/Album/song.txt',
    ]);
    await f.scan('quick');
    assertEquals(await f.suggested(), rows);
    await f.accept(rows[0].id);
    await f.scan();
    assertEquals((await f.shown()).map((entry) => entry.language), [
      'eng',
      'deu',
    ]);
    assertEquals((await f.suggested()).map(texts), [['Other words']]);
    assertEquals(await f.news(), []);
  },
);

suggestionTest('a dismissed set of languages stays dismissed', async (f) => {
  await f.embed('eng\0English words', 'deu\0Deutsche Worte');
  await f.write('song.txt', 'Other words');
  await f.scan();
  const [set] = await f.suggested();
  await createDecisions(f.store).reject(set.id);
  await f.scan();
  assertEquals((await f.suggested()).map(texts), [['Other words']]);
  // Also in another order, with other line breaks, or only a part of it.
  for (
    const lyrics of [
      ['deu\0Deutsche Worte', 'eng\0English words'],
      ['eng\0[00:01.000]English\n[00:02.000]words', 'deu\0Deutsche Worte'],
      ['deu\0Deutsche Worte'],
    ]
  ) {
    await f.embed(...lyrics);
    await f.scan();
    assertEquals((await f.suggested()).map(texts), [['Other words']]);
  }
  await f.embed('eng\0New words', 'deu\0Deutsche Worte');
  await f.scan();
  assertEquals((await f.suggested()).map(texts), [
    ['Other words'],
    ['New words', 'Deutsche Worte'],
  ]);
});

suggestionTest(
  'languages which were dismissed one by one stay dismissed',
  async (f) => {
    // Earlier versions suggested each of them alone.
    await f.write('song.txt', 'Other words');
    for (const text of ['English words', 'Deutsche Worte']) {
      await f.embed(`eng\0${text}`);
      await f.scan();
      const row = (await f.suggested()).find((row) => texts(row)[0] === text)!;
      await createDecisions(f.store).reject(row.id);
    }
    await f.embed('eng\0English words', 'deu\0Deutsche Worte');
    await f.scan();
    assertEquals((await f.suggested()).map(texts), [['Other words']]);
  },
);

suggestionTest(
  'what is too long together is suggested text by text',
  async (f) => {
    const long = (word: string) => Array(400).fill(word).join('|');
    const embedded = (word: string) => long(word).replaceAll('|', '\n');
    // Short lines take up more in a proposal than in the song.
    await f.embed(`eng\0${embedded('Word')}`, `deu\0${embedded('Wort')}`);
    await f.write('song.txt', 'Other words');
    await createState(f.store).set('lyrics.maxBytes', '9000');
    await f.scan();
    const rows = await f.suggested();
    assertEquals(rows.map(texts), [
      [long('Word')],
      [long('Wort')],
      ['Other words'],
    ]);
    await f.accept(rows[1].id);
    assertEquals((await f.shown()).map((entry) => entry.lines[0].text), [
      'Wort',
    ]);
  },
);

suggestionTest('one language of a file can be chosen alone', async (f) => {
  await f.embed('eng\0English words', 'deu\0Deutsche Worte');
  await f.write('song.txt', 'Other words');
  await f.scan();
  await f.accept((await f.suggested())[0].id, [0]);
  await f.scan();
  assertEquals((await f.shown()).map((entry) => entry.language), ['eng']);
  assertEquals(await f.news(), []);
  // Both of these were replaced.
  assertEquals((await f.suggested()).map(texts), [
    ['Other words'],
    ['Deutsche Worte'],
  ]);
});
