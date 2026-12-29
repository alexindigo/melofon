import { assert, assertEquals, assertRejects } from '@std/assert';
import { TagLib } from 'taglib-wasm';
import { parseFile } from 'music-metadata';
import { createMedia } from '../src/media.ts';
import {
  canRestoreEmptyTextTag,
  createTagWriter,
  readTextTags,
  snapshotTextTags,
  unchangedTagFacts,
  writeTags,
} from '../src/tags.ts';
import { olderMp3, textFixture } from './helpers/text-tags.ts';
import { tagged } from './helpers/tagged.ts';
import { vorbisVendor } from './helpers/vorbis-vendor.ts';
import type { FieldFixes, TextTags } from '../src/cleanup-rules.ts';
import { openStore } from '../src/store/index.ts';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { createDecisions } from '../src/decisions.ts';
import { createUnify } from '../src/unify.ts';
import { writeCandidateImage } from '../src/images.ts';
import { Buffer } from 'node:buffer';
import {
  canonicalId3Text,
  id3TagSize,
  storedId3Text,
} from '../src/id3-text.ts';

const formats = [
  'mp3',
  'mp3-v23',
  'mp3-v1',
  'mp3-dual',
  'flac',
  'm4a',
  'ogg',
  'opus',
  'wav',
];

for (const encoding of ['latin1', 'utf16'] as const) {
  for (const legacy of [false, true]) {
    for (
      const [artist, genre] of [
        ['Plain Artist', 'Rock'],
        ['AC/DC', 'Hard Rock'],
        ['Plain Artist', 'Rock/Pop'],
        ['Artist/Guest/Third', 'Rock/Pop'],
      ]
    ) {
      for (const operation of ['title', 'picture', 'lyrics'] as const) {
        Deno.test(`older MP3: ${encoding}, v1=${legacy}, ${artist}, ${genre}, ${operation}`, async () => {
          const dir = await Deno.makeTempDir({ prefix: 'older-mp3-' });
          const path = `${dir}/song.mp3`;
          try {
            await olderMp3(path, { encoding, legacy, artist, genre });
            const before = await readTextTags(path);
            const beforeMeta = await parseFile(path);
            const title = await snapshotTextTags(path, ['title']);
            const original = await Deno.readFile(path);
            const text = { title: ['Song'] };
            await writeTags(
              path,
              operation === 'title' ? { text } : operation === 'picture'
                ? {
                  picture: {
                    bytes: new Uint8Array(Buffer.from(
                      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
                      'base64',
                    )),
                    mime: 'image/png',
                  },
                }
                : { lyrics: { text: 'New words', lang: 'eng' } },
            );
            const after = await readTextTags(path);
            assertEquals(
              after,
              operation === 'title' ? { ...before, ...text } : before,
            );
            assertEquals(after.artists, [artist]);
            assertEquals(after.genre, [genre]);
            const meta = await parseFile(path);
            assertEquals(meta.common.comment, beforeMeta.common.comment);
            assertEquals(meta.common.track, beforeMeta.common.track);
            assertEquals(meta.common.disk, beforeMeta.common.disk);
            if (operation !== 'lyrics') {
              assertEquals(meta.common.lyrics, beforeMeta.common.lyrics);
            }
            {
              const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
              using file = await lib.open(path);
              assertEquals(file.properties()['KEEP:CUSTOM'], ['Keep/value']);
            }
            if (operation === 'title') {
              await writeTags(path, {
                text: title.values,
                expectedText: text,
                restoreText: title,
              });
              assertEquals(await readTextTags(path), before);
              assertEquals(
                (await parseFile(path)).common.title,
                'Artist - Song',
              );
              const restored = await snapshotTextTags(path, ['title']);
              assertEquals(restored, title);
            } else if (operation === 'picture') {
              assertEquals(meta.common.picture?.[0].format, 'image/png');
            } else assertEquals(meta.common.lyrics?.[0].text, 'New words');
            if (legacy) {
              assertEquals(
                (await Deno.readFile(path)).slice(-128),
                original.slice(-128),
              );
            }
          } finally {
            await Deno.remove(dir, { recursive: true });
          }
        });
      }
    }
  }
}

for (const artist of ['AC/DC', 'Artist/Guest/Third', 'First\0Second']) {
  for (const encoding of ['latin1', 'utf16'] as const) {
    for (const legacy of [false, true]) {
      Deno.test(`older MP3: undo exact stored artist values, ${artist.replaceAll('\0', '+')}, ${encoding}, v1=${legacy}`, async () => {
        const dir = await Deno.makeTempDir({ prefix: 'older-artist-undo-' });
        const path = `${dir}/song.mp3`;
        try {
          await olderMp3(path, { artist, encoding, legacy });
          const original = await snapshotTextTags(path, ['artists']);
          const before = await Deno.readFile(path);
          const frames = storedId3Text(before.subarray(0, id3TagSize(before)))
            .filter((f) => f.id === 'TPE1');
          await writeTags(path, {
            text: { artists: ['Chosen', 'Guest'] },
            expectedText: original.values,
          });
          assertEquals((await readTextTags(path)).artists, ['Chosen', 'Guest']);
          await writeTags(path, {
            text: original.values,
            restoreText: original,
          });
          assertEquals(
            (await readTextTags(path)).artists,
            original.values.artists,
          );
          const after = await Deno.readFile(path);
          assertEquals(
            canonicalId3Text(
              storedId3Text(after.subarray(0, id3TagSize(after))).filter((f) =>
                f.id === 'TPE1'
              ),
              4,
            ),
            canonicalId3Text(frames, 3),
          );
          assertEquals(await snapshotTextTags(path, ['artists']), original);
        } finally {
          await Deno.remove(dir, { recursive: true });
        }
      });
    }
  }
}

for (
  const [label, extra] of [
    ['year', [['TYER', '1991']]],
    ['date', [['TYER', '1991'], ['TDAT', '2512']]],
    ['time', [['TYER', '1991'], ['TDAT', '2512'], ['TIME', '1234']]],
    ['original year', [['TORY', '1980']]],
    ['involved people', [[
      'IPLS',
      'producer\0Producer/Guest\0guitar\0Player/Guest',
    ]]],
    ['combined', [['TYER', '1991'], ['TDAT', '2512'], ['TIME', '1234'], [
      'TORY',
      '1980',
    ], ['IPLS', 'producer\0Producer/Guest\0guitar\0Player/Guest']]],
  ] as [string, [string, string][]][]
) {
  for (const encoding of ['latin1', 'utf16'] as const) {
    for (const legacy of [false, true]) {
      for (const operation of ['title', 'picture', 'lyrics'] as const) {
        Deno.test(`older MP3: explicit ${label} conversion, ${encoding}, v1=${legacy}, ${operation}`, async () => {
          const dir = await Deno.makeTempDir({ prefix: 'older-date-' });
          const path = `${dir}/song.mp3`;
          try {
            await olderMp3(path, { extra, encoding, legacy });
            const original = await snapshotTextTags(path, ['title']);
            const before = await readTextTags(path);
            await writeTags(
              path,
              operation === 'title'
                ? { text: { title: ['Song'] } }
                : operation === 'picture'
                ? {
                  picture: {
                    bytes: await Deno.readFile(
                      'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
                    ),
                    mime: 'image/jpeg',
                  },
                }
                : { lyrics: { text: 'New words', lang: 'eng' } },
            );
            assertEquals((await readTextTags(path)).artists, before.artists);
            const meta = await parseFile(path);
            if (label === 'year') assertEquals(meta.common.year, 1991);
            if (label === 'date') assertEquals(meta.common.date, '1991-12-25');
            if (label === 'time') {
              assertEquals(meta.common.date, '1991-12-25T12:34');
            }
            if (label === 'original year') {
              assertEquals(meta.common.originaldate, '1980');
            }
            if (label === 'involved people') {
              const tags = meta.native['ID3v2.4'];
              assertEquals(tags.find((t) => t.id === 'TIPL')?.value, {
                producer: ['Producer/Guest'],
              });
              assertEquals(tags.find((t) => t.id === 'TMCL')?.value, {
                guitar: ['Player/Guest'],
              });
            }
            if (operation === 'title') {
              await writeTags(path, {
                text: original.values,
                restoreText: original,
              });
              assertEquals(await readTextTags(path), before);
            }
          } finally {
            await Deno.remove(dir, { recursive: true });
          }
        });
      }
    }
  }
}

for (
  const [label, extra] of [
    ['orphan date', [['TDAT', '2512']]],
    ['orphan time', [['TIME', '1234']]],
  ] as [string, [string, string][]][]
) {
  for (const operation of ['title', 'picture', 'lyrics'] as const) {
    Deno.test(`older MP3: ${label} loss still refuses ${operation}`, async () => {
      const dir = await Deno.makeTempDir({ prefix: 'older-loss-' });
      const path = `${dir}/song.mp3`;
      try {
        await olderMp3(path, { extra });
        const before = await Deno.readFile(path);
        const picture = {
          bytes: await Deno.readFile(
            'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
          ),
          mime: 'image/jpeg',
        };
        await assertRejects(
          () =>
            writeTags(
              path,
              operation === 'title'
                ? { text: { title: ['Song'] } }
                : operation === 'picture'
                ? { picture }
                : { lyrics: { text: 'New', lang: 'eng' } },
            ),
          Error,
          'unrelated tag',
        );
        assertEquals(await Deno.readFile(path), before);
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    });
  }
}

for (const operation of ['title', 'picture', 'lyrics'] as const) {
  Deno.test(`older MP3: retained UTF-16 empty text survives ${operation}; actual deletion refuses`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'older-empty-' });
    const path = `${dir}/song.mp3`;
    const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
    try {
      await olderMp3(path, { extra: [['TCOM', ''], ['TPUB', 'Label']] });
      const picture = {
        bytes: await Deno.readFile(
          'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
        ),
        mime: 'image/jpeg',
      };
      const change = operation === 'title'
        ? { text: { title: ['Song'] } }
        : operation === 'picture'
        ? { picture }
        : { lyrics: { text: 'New', lang: 'eng' } };
      await writeTags(path, change);
      const saved = await Deno.readFile(path);
      assertEquals(
        storedId3Text(saved.subarray(0, id3TagSize(saved))).find((f) =>
          f.id === 'TCOM'
        )?.values,
        [''],
      );
      const writer = createTagWriter({
        async editCopy(copy, change) {
          await writeTags(copy, change);
          using file = await lib.open(copy);
          // The empty frame is never in this copy, an ordinary one is.
          assertEquals(file.getId3v2Frames('TCOM'), []);
          file.setId3v2Frames('TPUB', []);
          await file.saveToFile(copy);
        },
      });
      await assertRejects(() => writer(path, change), Error, 'unrelated tag');
      assertEquals(await Deno.readFile(path), saved);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test('older MP3: TXXX Artists projection is covered by exact description and values', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'older-artists-' });
  const path = `${dir}/song.mp3`;
  try {
    await olderMp3(path, { extra: [['TXXX', 'Artists\0Singer/Guest']] });
    await writeTags(path, { text: { title: ['Song'] } });
    const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
    using file = await lib.open(path);
    assertEquals(file.properties().ARTISTS, ['Singer/Guest']);
    assertEquals((await parseFile(path)).common.artists, ['Singer/Guest']);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('older MP3: a second ID3 text tag cannot be silently lost', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'older-double-' });
  const path = `${dir}/song.mp3`;
  try {
    await olderMp3(path, { artist: 'Plain Artist', genre: 'Rock' });
    const original = await Deno.readFile(path);
    const size = id3TagSize(original)!;
    const data = Buffer.from('\0Hidden Artist', 'latin1');
    const frame = Buffer.alloc(10);
    frame.write('TPE1');
    frame.writeUInt32BE(data.length, 4);
    const second = Buffer.concat([
      Buffer.from([73, 68, 51, 3, 0, 0, 0, 0, 0, 10 + data.length]),
      frame,
      data,
    ]);
    await Deno.writeFile(
      path,
      Buffer.concat([
        original.subarray(0, size),
        second,
        original.subarray(size),
      ]),
    );
    const before = await Deno.readFile(path);
    await assertRejects(
      () => writeTags(path, { text: { title: ['Song'] } }),
      Error,
      'a second ID3v2 tag',
    );
    assertEquals(await Deno.readFile(path), before);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (
  const damage of [
    'artist',
    'genre',
    'date',
    'comment',
    'language',
    'description',
    'order',
    'count',
    'split',
  ]
) {
  for (const operation of ['title', 'picture', 'lyrics'] as const) {
    Deno.test(`older MP3: real ${damage} damage during ${operation} is refused before publication`, async () => {
      const dir = await Deno.makeTempDir({ prefix: 'older-damage-' });
      const path = `${dir}/song.mp3`;
      const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
      try {
        await olderMp3(path, {
          extra: [['TYER', '1991']],
          artist: damage === 'order' || damage === 'count' ? 'A\0B' : 'AC/DC',
        });
        const original = await Deno.readFile(path);
        const stat = await Deno.stat(path);
        const write = createTagWriter({
          async editCopy(copy, change) {
            await writeTags(copy, change);
            using file = await lib.open(copy);
            const property = damage === 'artist'
              ? 'artist'
              : damage === 'genre'
              ? 'genre'
              : damage === 'date'
              ? 'date'
              : undefined;
            if (property) {
              file.setProperties({
                ...file.properties(),
                [property]: ['Changed'],
              });
            }
            if (
              damage === 'order' || damage === 'count' || damage === 'split'
            ) {
              file.setProperties({
                ...file.properties(),
                artist: damage === 'order'
                  ? ['B', 'A']
                  : damage === 'count'
                  ? ['A', 'B', 'B']
                  : ['AC', 'DC'],
              });
            }
            if (['comment', 'language', 'description'].includes(damage)) {
              file.setId3v2Frames('COMM', [Buffer.concat([
                Buffer.from([3]),
                Buffer.from(damage === 'language' ? 'fra' : 'eng'),
                Buffer.from(damage === 'description' ? 'Other\0' : 'Note\0'),
                Buffer.from(damage === 'comment' ? 'Changed' : 'Keep comment'),
              ])]);
            }
            await file.saveToFile(copy);
          },
        });
        await assertRejects(
          async () =>
            write(
              path,
              operation === 'title'
                ? { text: { title: ['Song'] } }
                : operation === 'picture'
                ? {
                  picture: {
                    bytes: await Deno.readFile(
                      'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
                    ),
                    mime: 'image/jpeg',
                  },
                }
                : { lyrics: { text: 'New words', lang: 'eng' } },
            ),
          Error,
          'unrelated tag',
        );
        assertEquals(await Deno.readFile(path), original);
        assertEquals((await Deno.stat(path)).mtime, stat.mtime);
        assertEquals([...Deno.readDirSync(dir)].map((e) => e.name), [
          'song.mp3',
        ]);
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    });
  }
}

for (const first of ['cover', 'title']) {
  Deno.test(`text writer: open cover and title choices compose, ${first} first, across rescans`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'text-composition-' });
    const root = `${dir}/music`;
    const path = `${root}/song.mp3`;
    const store = await openStore(`${dir}/db`);
    try {
      await Deno.mkdir(root);
      await tagged(path, {
        TIT2: 'Artist - Song',
        TPE1: 'Artist',
        TALB: 'Album',
      });
      const library = await createLibraries(store).add('Fixture', root);
      await scanLibrary(store);
      const [song] = await store.catalog.scanFilesSnapshot();
      const [title] = await store.candidates.candidatesFor('song', song.id);
      const fields = title.details.fields as FieldFixes;
      const [album] = await store.catalog.listAlbums({
        sort: 'name',
        size: 10,
        offset: 0,
      });
      const image = new Uint8Array(Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ));
      const ref = (await writeCandidateImage(library, image, 'png'))!;
      const [cover] = await store.candidates.addCandidates([{
        entityType: 'album',
        entityId: album.id,
        kind: 'cover',
        source: 'fixture',
        confidence: 'medium',
        imageHash: ref.hash,
        imageExt: ref.ext,
        libraryId: library.id,
        origin: 'fixture',
      }]);
      assertEquals(cover.state, 'open');
      assertEquals(title.state, 'open');
      const writeCover = async () => {
        await createDecisions(store).accept(cover.id);
        const job = (await store.lookups.claimNext('core.unify'))!;
        await createUnify(store)(job, new AbortController().signal);
        await store.lookups.finish(job.id, { state: 'done' });
        await scanLibrary(store);
      };
      const writeTitle = async () => {
        const current = (await store.candidates.byId(title.id))!;
        assertEquals(current.state, 'open');
        assertEquals(current.details.fileHash, undefined);
        await writeTags(path, {
          text: { title: fields.title!.after },
          expectedText: { title: fields.title!.before },
        });
        await scanLibrary(store);
      };
      if (first === 'cover') {
        await writeCover();
        await writeTitle();
      } else {
        await writeTitle();
        await writeCover();
      }
      assertEquals((await readTextTags(path)).title, ['Song']);
      assertEquals((await parseFile(path)).common.picture?.map((p) => p.data), [
        image,
      ]);
    } finally {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}
for (const format of formats) {
  Deno.test(`text writer ${format}: chosen arrays, absence, unrelated tags, audio, exact restore`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'text-tags-' });
    const path = `${dir}/song.${format.startsWith('mp3') ? 'mp3' : format}`;
    try {
      await textFixture(path, format);
      const before = await readTextTags(path);
      const fields = [
        'title',
        'artists',
        'album',
        'albumArtists',
        'genre',
        'trackNumber',
      ] as const;
      const original = await snapshotTextTags(path, fields);
      const originalTrailer = format.startsWith('mp3')
        ? (await Deno.readFile(path)).slice(-128)
        : undefined;
      const meta = await parseFile(path);
      const fingerprint = await createMedia().fingerprint(path);
      const vendor = await vorbisVendor(path);
      const text: Partial<TextTags> = {
        title: ['Song'],
        artists: ['Artist', 'Guest'],
        album: ['New album'],
        albumArtists: ['Album Artist', 'Guest'],
        genre: null,
        trackNumber: [before.trackNumber?.[0]?.includes('/') ? '5/12' : '5'],
      };
      await writeTags(path, { text, expectedText: original.values });
      assertEquals(await readTextTags(path), text);
      assertEquals(
        unchangedTagFacts(await parseFile(path), { text }),
        unchangedTagFacts(meta, { text }),
      );
      assertEquals(await createMedia().fingerprint(path), fingerprint);
      assertEquals(await vorbisVendor(path), vendor);
      // A later, unrelated tag edit must not be replaced by a whole-file undo.
      await writeTags(path, { lyrics: { text: 'Later words', lang: 'eng' } });
      const later = await parseFile(path);
      await writeTags(path, {
        text: original.values,
        expectedText: text,
        restoreText: original,
      });
      assertEquals(await readTextTags(path), before);
      if (originalTrailer) {
        assertEquals((await Deno.readFile(path)).slice(-128), originalTrailer);
      }
      assertEquals(
        unchangedTagFacts(await parseFile(path), { text }),
        unchangedTagFacts(later, { text }),
      );
      assertEquals(await createMedia().fingerprint(path), fingerprint);
      assertEquals([...Deno.readDirSync(dir)].map((e) => e.name), [
        path.split('/').at(-1),
      ]);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

for (const format of ['mp3', 'flac', 'm4a', 'ogg', 'opus']) {
  Deno.test(`text writer ${format}: empty capability matches dependency readback`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'text-empty-' });
    const path = `${dir}/song.${format}`;
    const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
    try {
      await textFixture(path, format);
      {
        using file = await lib.open(path);
        file.setProperties({
          ...file.properties(),
          title: [''],
          artist: ['A', '', 'B'],
        });
        await file.saveToFile(path);
      }
      const values = await readTextTags(path);
      assertEquals(canRestoreEmptyTextTag(format), values.title?.[0] === '');
      assertEquals(
        canRestoreEmptyTextTag(format),
        values.artists?.includes('') ?? false,
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test('text writer: an unrelated empty MP3 frame stays empty', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'text-empty-unrelated-' });
  const path = `${dir}/song.mp3`;
  try {
    await tagged(path, { TIT2: 'Old', TCOM: '' });
    await writeTags(path, { text: { title: ['New'] } });
    const saved = await Deno.readFile(path);
    assertEquals(
      storedId3Text(saved.subarray(0, id3TagSize(saved))).map((frame) => [
        frame.id,
        frame.values,
      ]),
      [['TIT2', ['New']], ['TCOM', ['']]],
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('text writer: an unsupported empty before value cannot be accepted', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'text-empty-before-' });
  const path = `${dir}/song.mp3`;
  try {
    await tagged(path, { TIT2: '' });
    const bytes = await Deno.readFile(path);
    await assertRejects(
      () =>
        writeTags(path, {
          text: { title: ['Song'] },
          expectedText: { title: [''] },
        }),
      Error,
      'empty',
    );
    assertEquals(await Deno.readFile(path), bytes);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('text writer: stale before and edits during staging leave the live bytes untouched', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'text-stale-' });
  const path = `${dir}/song.mp3`;
  try {
    await tagged(path, { TIT2: 'Old' });
    const original = await Deno.readFile(path);
    await tagged(path, { TIT2: 'Old', TCOM: 'Later unrelated edit' });
    await writeTags(path, {
      text: { title: ['New'] },
      expectedText: { title: ['Old'] },
    });
    assertEquals((await readTextTags(path)).title, ['New']);
    assertEquals((await parseFile(path)).common.composer, [
      'Later unrelated edit',
    ]);
    await Deno.writeFile(path, original);
    await assertRejects(
      () =>
        writeTags(path, {
          text: { title: ['New'] },
          expectedText: { title: null },
        }),
      Error,
      'changed',
    );
    assertEquals(await Deno.readFile(path), original);
    const write = createTagWriter({
      async editCopy(copy, change) {
        await writeTags(copy, change);
        await tagged(path, { TIT2: 'External' });
      },
    });
    await assertRejects(
      () => write(path, { text: { title: ['New'] } }),
      Error,
      'changed',
    );
    assertEquals((await readTextTags(path)).title, ['External']);
    assert([...Deno.readDirSync(dir)].every((e) => e.name === 'song.mp3'));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('text writer: restore M4A empty, absent and ordered mixed values exactly', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'text-empty-restore-' });
  const path = `${dir}/song.m4a`;
  const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
  try {
    await textFixture(path, 'm4a');
    {
      using file = await lib.open(path);
      file.setProperties({
        ...file.properties(),
        title: [''],
        artist: [' A ', '', 'Guest'],
        album: [],
      });
      await file.saveToFile(path);
    }
    const original = await snapshotTextTags(path, [
      'title',
      'artists',
      'album',
    ]);
    assertEquals(original.values, {
      title: [''],
      artists: [' A ', '', 'Guest'],
      album: null,
    });
    const text = {
      title: ['Song'],
      artists: ['A', '', 'Guest'],
      album: ['Album'],
    };
    await writeTags(path, { text, expectedText: original.values });
    await writeTags(path, {
      text: original.values,
      expectedText: text,
      restoreText: original,
    });
    const restored = await readTextTags(path);
    for (const field of ['title', 'artists', 'album'] as const) {
      assertEquals(restored[field], original.values[field]);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

function chapter(...frames: [string, string][]) {
  return Buffer.concat([
    Buffer.from('one\0'),
    Buffer.from([0, 0, 0, 0, 0, 0, 3, 232]),
    Buffer.alloc(8, 255),
    ...frames.map(([id, text]) => {
      const header = Buffer.alloc(10);
      header.write(id);
      header.writeUInt32BE(text.length, 4);
      return Buffer.concat([header, Buffer.from(text, 'latin1')]);
    }),
  ]);
}

for (
  const [label, frame] of [
    [
      'the link of a chapter',
      [
        'CHAP',
        chapter(['TIT2', `\0${'x'.repeat(300)}`], [
          'WXXX',
          '\0\0https://example.test/',
        ]),
      ],
    ],
    ['the encryption mark of a private frame', [
      'PRIV',
      Buffer.from('\x01owner\0data'),
      0x40,
    ]],
  ] as [string, [string, Uint8Array, number?]][]
) {
  Deno.test(`older MP3: a save that would lose ${label} is refused`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'older-structure-' });
    const path = `${dir}/song.mp3`;
    try {
      await olderMp3(path, { raw: [frame] });
      const before = await Deno.readFile(path);
      await assertRejects(
        () => writeTags(path, { text: { title: ['Song'] } }),
        Error,
        'unrelated tag',
      );
      assertEquals(await Deno.readFile(path), before);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test('older MP3: ordinary chapters and private frames still save', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'older-chapters-' });
  const path = `${dir}/song.mp3`;
  try {
    await olderMp3(path, {
      raw: [
        ['CTOC', Buffer.from('toc\0\x03\x01one\0', 'latin1')],
        ['CHAP', chapter(['TIT2', '\0Chapter one'])],
        ['PRIV', Buffer.from('owner\0data')],
      ],
    });
    const before = (await parseFile(path)).format.chapters;
    assertEquals(before?.length, 1);
    await writeTags(path, { text: { title: ['Song'] } });
    assertEquals((await parseFile(path)).format.chapters, before);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
