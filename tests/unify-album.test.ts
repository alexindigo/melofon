import { assert, assertEquals, assertRejects } from '@std/assert';
import { Buffer } from 'node:buffer';
import { parseFile } from 'music-metadata';
import { createDecisions } from '../src/decisions.ts';
import { createLibraries } from '../src/libraries.ts';
import { imageHash, writeCandidateImage } from '../src/images.ts';
import { scanLibrary } from '../src/scan.ts';
import { openStore } from '../src/store/index.ts';
import { createMedia } from '../src/media.ts';
import {
  createTagWriter,
  privateCopyPrefix,
  readOrRefuse,
  writeTags,
} from '../src/tags.ts';
import { TagWriteRefusedError } from '../src/tag-refusal.ts';
import { createUnify } from '../src/unify.ts';
import {
  damagedApeTag,
  id3Tag,
  id3Text,
  mpegAudio,
  tagStructures,
} from './helpers/old-tags.ts';

const PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  ),
);
const APE = 'Its APE tag is damaged, or of a kind that cannot be saved.';

/** An album of numbered songs. `ape` ones can't take a cover without losing
 * tags; every song starts with its own old picture. */
async function albumFixture(ape: number[], songs = 4) {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-album-' });
  const root = `${dir}/music`;
  const folder = `${root}/Album`;
  await Deno.mkdir(folder, { recursive: true });
  const audio = await mpegAudio();
  const path = (n: number) => `${folder}/${n}.mp3`;
  for (let n = 1; n <= songs; n++) {
    await Deno.writeFile(
      path(n),
      Buffer.concat([
        id3Tag(4, [
          ['TIT2', id3Text(`Song ${n}`)],
          ['TPE1', id3Text('Artist')],
          ['TPE2', id3Text('Artist')],
          ['TALB', id3Text('Album')],
          ['TRCK', id3Text(String(n))],
          [
            'APIC',
            Buffer.concat([
              Buffer.from('\0image/png\0\x03\0', 'latin1'),
              PNG,
              Buffer.from('old'),
            ]),
          ],
        ]),
        audio.subarray(0, 8000 + n * 418),
        ...(ape.includes(n) ? [damagedApeTag()] : []),
      ]),
    );
  }
  let store = await openStore(`${dir}/db`);
  const library = await createLibraries(store).add('Music', root);
  await scanLibrary(store);
  const [{ albumId }] = await store.catalog.scanFilesSnapshot();
  async function offer(picture: Uint8Array) {
    const image = (await writeCandidateImage(library, picture, 'png'))!;
    const [{ id }] = await store.candidates.addCandidates([{
      entityType: 'album',
      entityId: albumId!,
      kind: 'cover',
      source: 'fixture',
      confidence: 'strong',
      imageHash: image.hash,
      imageExt: image.ext,
      libraryId: library.id,
      origin: 'fixture',
    }]);
    return id;
  }
  const id = await offer(PNG);
  const accept = (choice = id) => createDecisions(store).accept(choice);
  await accept();
  return {
    root,
    folder,
    path,
    database: `${dir}/db`,
    offer,
    accept,
    albumId: albumId!,
    get store() {
      return store;
    },
    async attempt(
      write: typeof writeTags = writeTags,
      signal = new AbortController().signal,
    ) {
      const job = (await store.lookups.claimNext('core.unify'))!;
      try {
        await createUnify(store, { writeTags: write })(job, signal);
        await store.lookups.finish(job.id, { state: 'done' });
      } catch (error) {
        await store.lookups.finish(job.id, {
          state: 'waiting',
          notBeforeMs: 0,
          error: String(error),
        });
        throw error;
      }
    },
    async files(choice = id) {
      return (await store.candidates.proposal(choice))!.files;
    },
    /** 1: has exactly the new cover. 0: still has its own picture. */
    async covers() {
      const hash = await imageHash(PNG);
      const result: number[] = [];
      for (let n = 1; n <= songs; n++) {
        const pictures = (await parseFile(path(n))).common.picture ?? [];
        result.push(
          pictures.length === 1 &&
            await imageHash(pictures[0].data) === hash
            ? 1
            : 0,
        );
      }
      return result;
    },
    leftovers: () =>
      [...Deno.readDirSync(folder)].map(({ name }) => name).filter((name) =>
        name.startsWith('.')
      ),
    folderCover: () => Deno.readFile(`${folder}/cover.png`),
    openLocal: async () =>
      (await store.candidates.candidatesFor('album', albumId!)).filter((c) =>
        c.source === 'local' && c.state === 'open' && !c.details.preserved
      ),
    async reopen() {
      await store.close().catch(() => {});
      store = await openStore(`${dir}/db`);
      await store.lookups.resetActive();
    },
    async close() {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

Deno.test('album cover: a song that would lose tags is left as it was and named, the others get it', async () => {
  const album = await albumFixture([2]);
  try {
    assertEquals(await album.files(), null);
    const before = await Deno.readFile(album.path(2));
    await album.attempt();
    assertEquals(await album.covers(), [1, 0, 1, 1]);
    assertEquals(await Deno.readFile(album.path(2)), before);
    assertEquals(await album.folderCover(), PNG);
    const files = (await album.files())!;
    assertEquals(
      [files.songCount, files.changedCount, files.waitingCount],
      [4, 3, 0],
    );
    assertEquals(
      files.refused.map(({ title, code, message }) => [title, code, message]),
      [['Song 2', 'ape_tag', APE]],
    );
    assertEquals(album.leftovers(), []);
    // Its own picture is no new choice, however often the library is scanned.
    await scanLibrary(album.store);
    await scanLibrary(album.store, undefined, undefined, undefined, {
      mode: 'quick',
    });
    assertEquals(await album.openLocal(), []);
  } finally {
    await album.close();
  }
});

Deno.test('album cover: a refusal does not count for a file that took the place of the refused one', async () => {
  const album = await albumFixture([2]);
  try {
    await album.attempt();
    await album.accept();
    // Another program saves the song just when its old answer is looked up.
    const { answer } = album.store.saves;
    album.store.saves.answer = async (...args) => {
      const known = await answer(...args);
      if (known?.reason) {
        album.store.saves.answer = answer;
        const bytes = await Deno.readFile(album.path(2));
        await Deno.writeFile(
          album.path(2),
          bytes.subarray(0, bytes.length - damagedApeTag().length),
        );
      }
      return known;
    };
    await assertRejects(() => album.attempt(), Error, 'changed');
    const files = (await album.files())!;
    assertEquals([files.refused, files.waitingCount], [[], 1]);
    await album.attempt();
    assertEquals(await album.covers(), [1, 1, 1, 1]);
  } finally {
    await album.close();
  }
});

Deno.test('album cover: when no song can take it, the folder still gets it', async () => {
  const album = await albumFixture([1, 2], 2);
  try {
    await album.attempt();
    assertEquals(await album.covers(), [0, 0]);
    assertEquals(await album.folderCover(), PNG);
    const files = (await album.files())!;
    assertEquals([files.songCount, files.changedCount, files.refused.length], [
      2,
      0,
      2,
    ]);
  } finally {
    await album.close();
  }
});

Deno.test('album cover: an unreadable, a vanished and a damaged song do not stop the rest', async () => {
  const album = await albumFixture([], 5);
  const written: string[] = [];
  const write: typeof writeTags = async (path, ...rest) => {
    written.push((await parseFile(path)).common.title!);
    await writeTags(path, ...rest);
  };
  try {
    await Deno.chmod(album.path(1), 0);
    await Deno.rename(album.path(3), `${album.root}/away.mp3`);
    const damaged = await Deno.readFile(album.path(4));
    damaged[9] = 0xff; // The size of the tag is no size any more.
    await Deno.writeFile(album.path(4), damaged);
    await assertRejects(() => album.attempt(write), Error, album.path(1));
    assertEquals(written, ['Song 2', 'Song 5']);
    assertEquals(await album.folderCover(), PNG);
    let files = (await album.files())!;
    assertEquals([files.changedCount, files.waitingCount], [2, 2]);
    assertEquals(files.refused.map(({ code }) => code), ['damaged_tags']);
    assertEquals(await Deno.readFile(album.path(4)), damaged);
    // Back again: only what is left is written.
    await Deno.chmod(album.path(1), 0o644);
    await Deno.rename(`${album.root}/away.mp3`, album.path(3));
    await album.attempt(write);
    assertEquals(written, ['Song 2', 'Song 5', 'Song 1', 'Song 3']);
    files = (await album.files())!;
    assertEquals([files.changedCount, files.waitingCount], [4, 0]);
    assertEquals(files.refused.length, 1);
    assertEquals(album.leftovers(), []);
  } finally {
    await Deno.chmod(album.path(1), 0o644).catch(() => {});
    await album.close();
  }
});

Deno.test('album cover: a refused song is asked once, until its file changes', async () => {
  const album = await albumFixture([2], 3);
  const asked: string[] = [];
  let fail = true;
  const write: typeof writeTags = async (path, ...rest) => {
    const title = (await parseFile(path)).common.title!;
    asked.push(title);
    if (title === 'Song 3' && fail) {
      throw Object.assign(new Error('Input/output error'), { code: 'EIO' });
    }
    await writeTags(path, ...rest);
  };
  try {
    await assertRejects(() => album.attempt(write), Error, 'Input/output');
    await assertRejects(() => album.attempt(write), Error, 'Input/output');
    assertEquals(asked, ['Song 1', 'Song 2', 'Song 3', 'Song 3']);
    // Without the APE tag it is another file, and an ordinary one.
    const bytes = await Deno.readFile(album.path(2));
    await Deno.writeFile(
      album.path(2),
      bytes.subarray(0, bytes.length - damagedApeTag().length),
    );
    fail = false;
    await album.attempt(write);
    assertEquals(await album.covers(), [1, 1, 1]);
    assertEquals((await album.files())!.refused, []);
  } finally {
    await album.close();
  }
});

for (
  const [step, stopAt] of [
    ['before the first song', 1],
    ['between two songs', 3],
    ['before the last song', 4],
  ] as const
) {
  Deno.test(`album cover: stopped ${step}, a restart goes on and ends with one complete list`, async () => {
    const album = await albumFixture([2]);
    const stop = new AbortController();
    const written: string[] = [];
    const write: typeof writeTags = async (path, change, signal) => {
      const title = (await parseFile(path)).common.title!;
      if (title === `Song ${stopAt}` && !stop.signal.aborted) {
        // The writer's own copy is there too when a server is killed.
        await Deno.copyFile(path, `${path}.killed`);
        stop.abort(new Error('stopped'));
      }
      signal?.throwIfAborted();
      written.push(title);
      await writeTags(path, change, signal);
    };
    try {
      await assertRejects(
        () => album.attempt(write, stop.signal),
        Error,
        'stopped',
      );
      const partial = (await album.files())!;
      assertEquals(partial.songCount, 4);
      assertEquals(
        partial.changedCount,
        (await album.covers()).reduce((sum, one) => sum + one, 0),
      );
      await assertRejects(() => album.folderCover(), Deno.errors.NotFound);
      assert(album.leftovers().length > 0);
      await album.reopen();
      await album.attempt(write);
      assertEquals(await album.covers(), [1, 0, 1, 1]);
      assertEquals(await album.folderCover(), PNG);
      assertEquals(written.toSorted(), [
        'Song 1',
        'Song 2',
        'Song 3',
        'Song 4',
      ]);
      const files = (await album.files())!;
      assertEquals(
        [files.changedCount, files.refused.length, files.waitingCount],
        [3, 1, 0],
      );
      assertEquals(album.leftovers(), []);
    } finally {
      await album.close();
    }
  });
}

for (
  const [step, title, covers] of [
    ['before', 'Song 1', [0, 0, 0, 0]],
    ['after', 'Song 1', [0, 0, 0, 0]],
    ['before', 'Song 3', [1, 0, 0, 0]],
    ['after', 'Song 4', [1, 0, 1, 0]],
    ['folder', '', [1, 0, 1, 1]],
  ] as const
) {
  Deno.test(`album cover: killed ${step} ${title}, every song is whole and the next start finishes`, async () => {
    const album = await albumFixture([2]);
    try {
      await album.store.close();
      const { signal } = await new Deno.Command(Deno.execPath(), {
        args: [
          'run',
          '--frozen',
          '--cached-only',
          '--node-modules-dir=manual',
          '--allow-all',
          'tests/fixtures/album-kill.ts',
          album.database,
          step,
          title,
        ],
        stdout: 'null',
        stderr: 'inherit',
      }).output();
      assertEquals(signal, 'SIGKILL');
      assertEquals(await album.covers(), [...covers]);
      await assertRejects(() => album.folderCover(), Deno.errors.NotFound);
      await album.reopen();
      await album.attempt();
      assertEquals(await album.covers(), [1, 0, 1, 1]);
      assertEquals(await album.folderCover(), PNG);
      const files = (await album.files())!;
      assertEquals(
        [files.changedCount, files.refused.length, files.waitingCount],
        [3, 1, 0],
      );
      assertEquals(album.leftovers(), []);
    } finally {
      await album.close();
    }
  });
}

Deno.test('private copies: a copy of a copy keeps its name, any other gets the usual one', () => {
  assertEquals(privateCopyPrefix('/music/song.mp3'), '.tags-');
  assertEquals(privateCopyPrefix('/music/song.mp3', 'a'), '.tags-a.');
  assertEquals(privateCopyPrefix('/music/.unify-a.b'), '.unify-a.b.');
});

Deno.test('album cover: choosing it again starts without the counts of the last time', async () => {
  const album = await albumFixture([2]);
  try {
    await album.attempt();
    assertEquals((await album.files())!.changedCount, 3);
    await album.accept();
    assertEquals(await album.files(), null);
    await album.attempt();
    assertEquals((await album.files())!.changedCount, 3);
  } finally {
    await album.close();
  }
});

Deno.test('album cover: a song that refused another cover still counts when it has the chosen one', async () => {
  const album = await albumFixture([2]);
  try {
    await album.attempt();
    assertEquals((await album.files())!.refused.length, 1);
    // Back to the picture that every song had, and song 2 still has.
    const earlier = await album.offer(
      new Uint8Array(Buffer.concat([
        PNG,
        Buffer.from('old'),
      ])),
    );
    await album.accept(earlier);
    await album.attempt();
    const files = (await album.files(earlier))!;
    assertEquals([files.changedCount, files.refused], [4, []]);
  } finally {
    await album.close();
  }
});

Deno.test('reading a file: only damage in its own bytes is final, whatever the reader says', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'read-or-refuse-' });
  const path = `${dir}/song.mp3`;
  const failure = (error: unknown) => () => Promise.reject(error);
  const outcome = (error: unknown) =>
    readOrRefuse(path, failure(error)).then(() => 'read', (e) => e);
  try {
    const structures = await tagStructures();
    await Deno.writeFile(path, structures['ID3v2.4, ordinary frames'].bytes);
    assertEquals(await readOrRefuse(path, () => Promise.resolve(3)), 3);
    for (
      const error of [
        // How FFmpeg, TagLib and a disk tell it.
        Object.assign(new Error('Input/output error'), { code: -5 }),
        new Error('Failed to determine audio format'),
        Object.assign(new Error('disk'), { code: 'EIO' }),
      ]
    ) assertEquals(await outcome(error), error);
    for (
      const name of [
        'cut inside the tag',
        'tag size too large',
        'frame size too large',
      ]
    ) {
      await Deno.writeFile(path, structures[name].bytes);
      const refused = await outcome(new Error('any'));
      assert(refused instanceof TagWriteRefusedError, name);
      assertEquals(refused.reason, 'damaged_tags', name);
    }
    await Deno.writeFile(path, new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2]));
    assertEquals((await outcome(new Error('any'))).reason, 'unsupported');
    // The reader hid that the file is gone.
    await Deno.remove(path);
    assert(await outcome(new Error('any')) instanceof Deno.errors.NotFound);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (
  const [name, wrong, final] of [
    ['once', [1], false],
    ['every time', [1, 3], true],
    ['for the song itself', [0], false],
  ] as const
) {
  Deno.test(`writer: audio that reads differently ${name} is ${final ? 'a refusal' : 'tried again'}`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'writer-twice-' });
    const path = `${dir}/song.mp3`;
    let reads = 0;
    const media = createMedia();
    const write = createTagWriter({
      async fingerprint(file) {
        const found = await media.fingerprint(file);
        return (wrong as readonly number[]).includes(reads++)
          ? { ...found, fingerprint: 'other' }
          : found;
      },
    });
    try {
      const { bytes } = (await tagStructures())['ID3v2.4, ordinary frames'];
      await Deno.writeFile(path, bytes);
      const error = await assertRejects(
        () => write(path, { text: { title: ['Song'] } }),
        Error,
      );
      assertEquals(error instanceof TagWriteRefusedError, final);
      assertEquals(await Deno.readFile(path), new Uint8Array(bytes));
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}
