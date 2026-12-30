import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from '@std/assert';
import { Buffer } from 'node:buffer';
import {
  createLyrics,
  differingPlaces,
  embeddedLyrics,
  fitTogether,
  lyricsCollectionHash,
  type LyricsEntry,
  lyricsHash,
  lyricsPlaces,
  lyricsSidecarPath,
  lyricsSidecars,
  type LyricsSource,
  lyricsTagValue,
  lyricsVariantHash,
  lyricsVersions,
  lyricsWords,
  managedLyricsSidecarHash,
  normalizeLyricsProposal,
  parseLyrics,
  parseSerializedLyrics,
  readLyricsSidecar,
  sameLyricsVariants,
  selectLyricsEntries,
  serializedBytes,
  serializeLyrics,
  uniqueLyricsEntries,
} from '../src/lyrics.ts';
import {
  parseLyricsEntries,
  parseLyricsEntry,
} from '../src/lookups/lyrics-values.ts';
import { openStore } from '../src/store/index.ts';
import { tagLyricsVariants } from '../src/tags.ts';
import type { IAudioMetadata } from 'music-metadata';

const plain: LyricsEntry = {
  language: 'eng',
  synced: false,
  lines: [{ text: 'Same words' }],
};
const timed: LyricsEntry = {
  language: 'eng',
  synced: true,
  lines: [{ text: 'Same words', start: 1000 }],
};
const rich: LyricsEntry = {
  language: 'en-US',
  synced: true,
  kind: 'translation',
  agents: [{ id: 'lead', role: 'main', name: 'Lead' }, {
    id: 'bg',
    role: 'bg',
  }],
  offset: -50,
  artist: 'Artist',
  title: 'Song',
  lines: [{
    text: 'Same words',
    start: 1000,
    end: 3000,
    vocals: [{
      agentId: 'lead',
      text: 'Same',
      start: 1000,
      end: 1900,
      cues: [{
        start: 1100,
        end: 1800,
        text: 'Same',
        byteStart: 0,
        byteEnd: 3,
      }],
    }, {
      agentId: 'bg',
      text: 'words',
      cues: [{
        start: 1500,
        end: 2500,
        text: 'words',
        byteStart: 0,
        byteEnd: 4,
      }],
    }],
  }],
};

Deno.test('lyrics exact serialization preserves every admitted field and ordinary LRC', () => {
  const partialEnds: LyricsEntry = {
    ...timed,
    lines: [{
      text: 'Same words',
      start: 1000,
      end: 4000,
      cues: [
        { start: 1000, end: 1400, text: 'Same', byteStart: 0, byteEnd: 3 },
        { start: 2000, text: 'words', byteStart: 5, byteEnd: 9 },
      ],
    }],
  };
  for (
    const entry of [plain, timed, rich, partialEnds, {
      ...plain,
      kind: 'pronunciation' as const,
      title: 'A]\n[ti:B',
      lines: [{ text: '[00:01.000]literal\nsecond line' }],
    }]
  ) {
    const text = serializeLyrics(entry);
    assertEquals(parseLyrics(text), entry);
    if (entry !== plain && entry !== timed) {
      assert(text.startsWith('[melofon-v1:'));
      assertEquals(parseSerializedLyrics(text), entry);
    }
  }
  assertEquals(serializeLyrics(timed), '[lang:eng]\n[00:01.000]Same words');
  assertEquals(serializeLyrics(plain), '[lang:eng]\nSame words');
  assertThrows(() =>
    parseLyricsEntry({ ...rich, lines: [{ text: 'bad', start: -1 }] })
  );
  assertThrows(() => parseLyricsEntries([]));
  assertEquals(lyricsTagValue(timed).synced, [{
    timeMs: 1000,
    text: '\nSame words',
  }]);
  const longTiming = {
    ...timed,
    lines: [{ text: 'Same words', start: 0x100000000 }],
  };
  assertEquals(lyricsTagValue(longTiming).synced, undefined);
  assertEquals(parseLyrics(lyricsTagValue(longTiming).text), longTiming);
});

Deno.test('lyrics metadata cannot override edited fallback or malformed/noncanonical payloads', () => {
  const text = serializeLyrics(rich);
  const stale = text.replace(
    '[00:01.000]Same words',
    '[00:01.000]Edited words',
  );
  assertEquals(parseSerializedLyrics(stale), null);
  assertEquals(parseLyrics(stale)?.lines, [{
    start: 1000,
    text: 'Edited words',
  }]);
  assertEquals(parseLyrics(stale.replaceAll('\n', '\r\n')), parseLyrics(stale));
  assertEquals(parseSerializedLyrics('[melofon-v1:garbage]\nWords'), null);
  assertEquals(parseLyrics('[melofon-v1:garbage]\nWords')?.lines, [{
    text: 'Words',
  }]);
  const invalid = Buffer.from(JSON.stringify({ ...rich, extra: true }))
    .toString('base64url');
  assertEquals(parseSerializedLyrics(`[melofon-v1:${invalid}]\nWords`), null);
});

Deno.test('enhanced sidecar and proposal parsers both reject cues before the line', () => {
  const early = {
    language: 'xxx',
    synced: true,
    lines: [{
      text: 'Word',
      start: 1000,
      cues: [{ start: 999, text: 'Word', byteStart: 0, byteEnd: 3 }],
    }],
  };
  assertThrows(() => parseLyricsEntry(early), Error, 'Unordered');
  assertEquals(parseLyrics('[00:01.000]<00:00.999>Word', true), null);
  const valid = parseLyrics('[00:01.000]<00:01.000>Word', true);
  assertEquals(valid, parseLyricsEntry(valid));
});

Deno.test('lyrics proposal identity distinguishes timing/language while legacy identity stays words-only', async () => {
  const translated = { ...plain, language: 'fra' };
  assertEquals(await lyricsHash(plain), await lyricsHash(timed));
  assertNotEquals(
    await lyricsVariantHash(plain),
    await lyricsVariantHash(timed),
  );
  assertNotEquals(
    await lyricsVariantHash(plain),
    await lyricsVariantHash(translated),
  );
  const entries = [plain, timed, translated];
  const proposal = {
    source: 'fixture',
    imageHash: await lyricsCollectionHash(entries),
    details: { lyrics: { entries } },
  };
  assertEquals(await normalizeLyricsProposal(proposal, 10000), entries);
  assertEquals(
    await normalizeLyricsProposal({
      source: 'local',
      imageHash: await lyricsHash(plain),
      details: { lyrics: { entry: plain } },
    }, 10000),
    [plain],
  );
  await assertRejects(() =>
    normalizeLyricsProposal({ ...proposal, imageHash: 'modified' }, 10000)
  );
  await assertRejects(() => normalizeLyricsProposal(proposal, 10));
  assertEquals(selectLyricsEntries(entries), entries);
  assertEquals(selectLyricsEntries(entries, [2, 0]), [plain, translated]);
  for (const indexes of [[], [0, 0], [-1], [3], [0.5], [NaN]]) {
    assertThrows(() => selectLyricsEntries(entries, indexes));
  }
  assert(sameLyricsVariants(entries, [...entries].reverse()));
  assert(!sameLyricsVariants(entries, [plain, translated]));
  assert(!sameLyricsVariants([plain, plain], [plain]));
});

Deno.test('lyrics acceptance collapses only exact normalized duplicates without changing proposal identity', async () => {
  // Different property insertion order is not a different normalized variant.
  const { lines, ...fields } = rich;
  const reordered = { lines: structuredClone(lines), ...fields };
  const entries = [rich, reordered, plain, structuredClone(rich), timed];
  const before = structuredClone(entries);
  const indexes = [4, 3, 2, 1, 0];
  assertEquals(uniqueLyricsEntries(entries), [rich, plain, timed]);
  assertEquals(selectLyricsEntries(entries), [rich, plain, timed]);
  assertEquals(selectLyricsEntries(entries, indexes), [rich, plain, timed]);
  assertEquals(selectLyricsEntries(entries, [3, 1]), [rich]);
  assertEquals(selectLyricsEntries(entries, [4, 2, 1]), [rich, plain, timed]);
  assertThrows(() => selectLyricsEntries(entries, [1, 1]));
  assertEquals(entries, before);
  assertEquals(indexes, [4, 3, 2, 1, 0]);
  const selected = uniqueLyricsEntries(entries);
  selected[0].lines[0].text = 'Changed output';
  assertEquals(
    entries,
    before,
    'selected entries do not alias the caller payload',
  );
  const hash = await lyricsCollectionHash(entries);
  const uniqueHash = await lyricsCollectionHash([rich, plain, timed]);
  assertNotEquals(hash, uniqueHash);
  const proposal = {
    source: 'fixture',
    imageHash: hash,
    details: { lyrics: { entries } },
  };
  assertEquals(await normalizeLyricsProposal(proposal, 10000), before);
  // Even an acceptance that would collapse to one must validate the full original.
  const duplicates = [rich, structuredClone(rich)];
  const duplicateProposal = {
    source: 'fixture',
    imageHash: await lyricsCollectionHash(duplicates),
    details: { lyrics: { entries: duplicates } },
  };
  const singleSize =
    new TextEncoder().encode(JSON.stringify({ entries: [rich] })).length;
  await assertRejects(() =>
    normalizeLyricsProposal(duplicateProposal, singleSize)
  );
  await assertRejects(() =>
    normalizeLyricsProposal({
      ...proposal,
      imageHash: uniqueHash,
    }, 10000)
  );
});

Deno.test('lyrics proposal budget measures local entries and the full provider proposal', async () => {
  const payload = { entry: plain };
  const limit = new TextEncoder().encode(JSON.stringify(payload)).length;
  const detail = {
    ...payload,
    origin: 'song.txt',
    bytes: Buffer.from(plain.lines[0].text).toString('base64'),
  };
  const local = {
    source: 'local',
    imageHash: await lyricsHash(plain),
    details: { lyrics: detail },
  };
  const provider = {
    ...local,
    source: 'fixture',
    details: {
      lyrics: { ...payload, origin: 'https://fixture.invalid/lyrics' },
    },
  };
  await assertRejects(
    () => normalizeLyricsProposal(provider, limit),
    Error,
    'exceed lyrics.maxBytes',
  );
  assertEquals(await normalizeLyricsProposal(local, limit), [plain]);
  await assertRejects(
    () => normalizeLyricsProposal(local, limit - 1),
    Error,
    'exceed lyrics.maxBytes',
  );
});

Deno.test('lyrics acceptance retains every same-word language, timing and rich-field difference', () => {
  const changes: Array<(entry: LyricsEntry) => void> = [
    (entry) => {
      entry.language = 'en-us';
    },
    (entry) => {
      entry.kind = 'pronunciation';
    },
    (entry) => {
      entry.offset = -49;
    },
    (entry) => {
      entry.artist = 'Other Artist';
    },
    (entry) => {
      entry.title = 'Other Title';
    },
    (entry) => {
      entry.agents![0].name = 'Other Lead';
    },
    (entry) => {
      entry.agents![1].role = 'voice';
    },
    (entry) => {
      entry.lines[0].start = 999;
    },
    (entry) => {
      entry.lines[0].end = 3001;
    },
    (entry) => {
      entry.lines[0].vocals![0].start = 1001;
    },
    (entry) => {
      entry.lines[0].vocals![0].end = 1901;
    },
    (entry) => {
      entry.lines[0].vocals![0].cues[0].start = 1101;
    },
    (entry) => {
      entry.lines[0].vocals![0].cues[0].end = 1801;
    },
  ];
  const variants = changes.map((change) => {
    const entry = structuredClone(rich);
    change(entry);
    return entry;
  });
  const entries = [rich, ...variants];
  assertEquals(
    uniqueLyricsEntries([...entries, ...structuredClone(entries)]),
    entries,
  );
  assertEquals(selectLyricsEntries(entries), entries);
});

Deno.test('lyrics sidecar owner reads the exact managed set and preserves loose precedence and stem boundaries', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'lyrics-variants-' });
  const store = await openStore(`${dir}/data`);
  try {
    const path = `${dir}/song.mp3`;
    const service = createLyrics(store);
    await Deno.writeTextFile(`${dir}/song.txt`, 'Plain fallback');
    await Deno.writeTextFile(`${dir}/song.lrc`, '[00:00.000]Timed fallback');
    assertEquals(service.shown(await service.sources(path, [])), [{
      language: 'xxx',
      synced: true,
      lines: [{ start: 0, text: 'Timed fallback' }],
    }]);
    for (const entry of [plain, rich]) {
      const side = await lyricsSidecarPath(path, entry, true);
      const text = serializeLyrics(entry);
      await Deno.writeTextFile(
        side,
        entry === rich ? text.replaceAll('\n', '\r\n') : text,
      );
      assertEquals(
        managedLyricsSidecarHash(side, path),
        await lyricsVariantHash(entry),
      );
      assertEquals(
        (await readLyricsSidecar(side, 10000, false, path)).entry,
        entry,
      );
    }
    const shown = service.shown(await service.sources(path, []));
    assert(sameLyricsVariants(shown, [plain, rich]));
    const foreign = await lyricsSidecarPath(
      `${dir}/song.extra.mp3`,
      timed,
      true,
    );
    await Deno.writeTextFile(foreign, serializeLyrics(timed));
    assert(!(await lyricsSidecars(path)).includes(foreign));
    const corrupted = await lyricsSidecarPath(path, timed, true);
    await Deno.writeTextFile(corrupted, serializeLyrics(plain));
    assertEquals(
      (await readLyricsSidecar(corrupted, 10000, false, path)).entry,
      null,
    );
    await Deno.remove(corrupted);
    await Deno.symlink(`${dir}/song.txt`, corrupted);
    assert(!(await lyricsSidecars(path)).includes(corrupted));
    await assertRejects(() => readLyricsSidecar(corrupted, 10000));
    assertEquals(
      await lyricsSidecarPath(path, plain, false),
      `${dir}/song.txt`,
    );
    assertEquals(
      managedLyricsSidecarHash(
        `${dir}/song.lyrics-${'a'.repeat(64)}.txt`,
        `${dir}/song.lyrics-${'a'.repeat(64)}.mp3`,
      ),
      undefined,
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('lyrics generated SYLT pairs only with its matching USLT; legacy alternatives remain', () => {
  const native = {
    ID3v24: [{
      id: 'USLT',
      value: {
        language: 'eng',
        descriptor: 'melofon-v1:0',
        text: serializeLyrics(timed),
      },
    }, {
      id: 'SYLT',
      value: {
        language: 'eng',
        descriptor: 'melofon-v1:0',
        contentType: 1,
        timeStampFormat: 2,
        syncText: [{ text: '\nSame words', timestamp: 1000 }],
      },
    }, {
      id: 'SYLT',
      value: {
        language: 'eng',
        descriptor: 'legacy',
        contentType: 1,
        timeStampFormat: 2,
        syncText: [{ text: '\nOther words', timestamp: 2000 }],
      },
    }],
  };
  const entries = embeddedLyrics({ native } as unknown as IAudioMetadata);
  assertEquals(entries.length, 2);
  assertEquals(entries[0].entry, timed);
  assertEquals(entries[1].entry.lines[0].text, 'Other words');
  assertEquals(tagLyricsVariants({ text: 'one' })[0].description, '');
  assertEquals(
    tagLyricsVariants([{ text: 'one' }, { text: 'two' }]).map((v) =>
      v.description
    ),
    ['melofon-v1:0', 'melofon-v1:1'],
  );
  assertThrows(() => tagLyricsVariants([]));
});

const source = (
  origin: string,
  text: string,
  more: Partial<LyricsSource> = {},
): LyricsSource => ({
  origin,
  entry: {
    language: 'xxx',
    synced: false,
    lines: text.split('|').map((text) => ({ text })),
  },
  ...more,
});

Deno.test('lyrics words ignore timing, language and line breaks, and nothing else', () => {
  assertEquals(lyricsWords(timed), lyricsWords(plain));
  const { entry } = source('a', 'One  two||three |');
  assertEquals(lyricsWords(entry), 'One two three');
  assertEquals(
    lyricsWords(source('a', 'One|two three').entry),
    'One two three',
  );
  assertEquals(
    lyricsWords(source('a', 'Cafe\u0301').entry),
    lyricsWords(source('a', 'Caf\u00e9').entry),
  );
  assertNotEquals(
    lyricsWords(source('a', 'one two three').entry),
    lyricsWords(entry),
  );
});

Deno.test('lyrics places come in the order in which they are shown', () => {
  const loose = source('song.lrc', 'loose');
  const other = source('song.txt', 'other');
  const own = ['one', 'two'].map((text) =>
    source(`song.lyrics-${text}.txt`, text, { managed: true })
  );
  const embedded = ['one', 'two'].map((text) => source('embedded', text));
  assertEquals(lyricsPlaces([]), []);
  assertEquals(lyricsPlaces([loose, own[0], other, own[1]]), [
    own,
    [loose],
    [other],
  ]);
  assertEquals(lyricsPlaces([...embedded, loose, ...own]), [
    embedded,
    own,
    [loose],
  ]);
});

Deno.test('lyrics places differ only where one says what is not shown', () => {
  const place = (name: string, ...texts: string[]) =>
    texts.map((text) => source(name, text));
  const differing = (...places: LyricsSource[][]) =>
    differingPlaces(places).map((place) => place[0].origin);
  assertEquals(differing(), []);
  assertEquals(differing(place('a', 'one', 'two')), []);
  // Equal, a part, and the same with other line breaks.
  assertEquals(
    differing(place('a', 'one', 'two'), place('b', 'two', 'one')),
    [],
  );
  assertEquals(
    differing(place('a', 'one', 'two', 'three'), place('b', 'three', 'one')),
    [],
  );
  assertEquals(differing(place('a', 'one|two'), place('b', 'one||two')), []);
  // Something else, beside a repetition of either of them.
  assertEquals(
    differing(place('a', 'one', 'two'), place('b', 'one'), place('c', 'new')),
    ['a', 'c'],
  );
  assertEquals(
    differing(place('a', 'one'), place('b', 'new'), place('c', 'new')),
    ['a', 'c'],
  );
  // More than what is shown.
  assertEquals(differing(place('a', 'one'), place('b', 'one', 'two')), ['b']);
});

Deno.test('lyrics of one place become one version that can be chosen', async () => {
  const one = source('embedded', 'one');
  const two = source('embedded', 'two');
  const details = async (place: LyricsSource[], maxBytes = 10000) =>
    (await lyricsVersions(place, maxBytes)).map(({ details }) =>
      details!.lyrics
    );
  assertEquals(await lyricsVersions([one], 10000), [{
    imageHash: await lyricsHash(one.entry),
    details: { lyrics: one },
  }]);
  // Several forms of the same words stay one text, as it was always stored.
  const again = source('embedded', 'one', { native: 'another tag' });
  assertEquals(await details([one, again]), [again]);
  const together = { origin: 'embedded', entries: [one.entry, two.entry] };
  assertEquals(await details([one, two, one]), [together]);
  const [both] = await lyricsVersions([one, two], 10000);
  assertEquals(
    await normalizeLyricsProposal({
      source: 'local',
      imageHash: both.imageHash,
      details: both.details!,
    }, 10000),
    [one.entry, two.entry],
  );
  // A text which nobody could choose doesn't spoil the others.
  const empty = source('embedded', ' ');
  assertEquals(await details([one, two, empty]), [together]);
  assertEquals(await details([one, empty]), [one]);
  assertEquals(await details([empty]), [empty]);
  // The longest which can be proposed together, and one byte less.
  const size = new TextEncoder().encode(
    JSON.stringify({ entries: together.entries }),
  ).length;
  assertEquals(await details([one, two], size), [together]);
  assertEquals(await details([one, two], size - 1), [one, two]);
});

Deno.test('lyrics fit together when the proposal and the song can take them', () => {
  const entries = [plain, timed];
  const proposed = new TextEncoder().encode(JSON.stringify({ entries })).length;
  assertEquals(
    serializedBytes(entries),
    '[lang:eng]\nSame words[lang:eng]\n[00:01.000]Same words'.length,
  );
  assert(fitTogether(entries, proposed));
  assert(!fitTogether(entries, proposed - 1));
  // Rich facts take up more in the song than in the proposal.
  const written = serializedBytes([rich]);
  assert(
    written > new TextEncoder().encode(
      JSON.stringify({ entries: [rich] }),
    ).length,
  );
  assert(fitTogether([rich], written));
  assert(!fitTogether([rich], written - 1));
});
