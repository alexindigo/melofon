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
import { textFixture } from './helpers/text-tags.ts';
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

const formats = [
  'mp3',
  'mp3-v23',
  'mp3-v1',
  'mp3-dual',
  'flac',
  'm4a',
  'ogg',
  'opus',
];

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

Deno.test('text writer: unrelated empty MP3 frame refuses publication without losing bytes', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'text-empty-unrelated-' });
  const path = `${dir}/song.mp3`;
  try {
    await tagged(path, { TIT2: 'Old', TCOM: '' });
    const before = await Deno.readFile(path);
    await assertRejects(
      () => writeTags(path, { text: { title: ['New'] } }),
      Error,
      'unrelated',
    );
    assertEquals(await Deno.readFile(path), before);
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
