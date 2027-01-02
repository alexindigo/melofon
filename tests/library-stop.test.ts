// The server stops while the disk of a library doesn't answer.
import fs from 'node:fs/promises';
import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { normalize } from 'node:path';
import { stableId } from '../src/albums.ts';
import { fieldFixHash } from '../src/cleanup.ts';
import { createDecisions } from '../src/decisions.ts';
import { pictureSignature, writeCandidateImage } from '../src/images.ts';
import { createLibraries, type LibraryRow } from '../src/libraries.ts';
import {
  chmodLibraryFile,
  createLibraryLanes,
  endAtLibraryStop,
  LibraryStopped,
  openingLibraryCall,
  openLibraryFile,
  openLibraryFileWith,
  removeLibraryFile,
  renameLibraryFile,
  setLibraries,
  startLibraryCalls,
  stopLibraryCalls,
  throwIfLibraryStopped,
} from '../src/library-files.ts';
import {
  createLibraryUpload,
  type LibraryUpload,
} from '../src/library-upload.ts';
import { createLookupRunner } from '../src/lookups/runner.ts';
import { lyricsCollectionHash } from '../src/lyrics.ts';
import { resizeImage } from '../src/media.ts';
import { scanLibrary, type ScanService } from '../src/scan.ts';
import { createState, type State } from '../src/state.ts';
import type { CandidateInput } from '../src/store/candidates.ts';
import { openStore, type Store } from '../src/store/index.ts';
import { contents, differentCalls, diskCalls } from './helpers/disk-calls.ts';
import { HANG_GUARD_MS, withinRunningTime } from './helpers/http.ts';
import { processOutput } from './helpers/fixture-process.ts';
import { tagged } from './helpers/tagged.ts';
import { librariesAt } from './helpers/library-files.ts';
import { rawSql } from '../src/store/testing.ts';
import { relocationLibrary } from './helpers/relocation-library.ts';

const never = () => new Promise<never>(() => {});

Deno.test('a stop ends every wait and lets nothing begin', async () => {
  const lanes = createLibraryLanes(), begun: string[] = [];
  lanes.setLibraries(librariesAt('/music', '/other'));
  const call = (name: string) =>
    lanes.call(`/music/${name}`, () => {
      begun.push(name);
      return never();
    });
  const waiting = Array.from({ length: 6 }, (_, i) => call(`${i}`));
  const native = lanes.untilStop(never);
  lanes.stop();
  for (const one of [...waiting, native, call('late')]) {
    const error = await assertRejects(() => one, DOMException, 'server stops');
    assertEquals(error.name, 'AbortError');
  }
  assertEquals(begun, ['0', '1', '2', '3']);
  assertEquals(await lanes.call('/data/x', () => Promise.resolve(1)), 1);
  lanes.start();
  assertEquals(await lanes.call('/other/x', () => Promise.resolve(2)), 2);
});

Deno.test('what waits in the queue at a stop never begins, whatever signal it has', async () => {
  const lanes = createLibraryLanes(), begun: string[] = [];
  lanes.setLibraries(librariesAt('/music'));
  const disk = Promise.withResolvers<void>();
  const call = (name: string, signal?: AbortSignal) =>
    lanes.call(`/music/${name}`, () => {
      begun.push(name);
      return disk.promise;
    }, { signal });
  const first = Array.from({ length: 4 }, (_, i) => call(`${i}`));
  const waiting = [call('5'), call('6', new AbortController().signal)];
  lanes.stop();
  for (const one of [...first, ...waiting]) {
    await assertRejects(() => one, LibraryStopped);
  }
  // The disk answers, and their places are free.
  disk.resolve();
  lanes.start();
  const [library] = librariesAt('/music');
  lanes.setLibraries([library]);
  // The next start comes after all that was begun.
  await lanes.withFiles(lanes.lifeOf(library), () => Promise.resolve());
  assertEquals(begun, ['0', '1', '2', '3']);
});

Deno.test('what is open is closed at a stop, but nobody waits for it', async () => {
  const lanes = createLibraryLanes();
  lanes.setLibraries(librariesAt('/music', '/other'));
  const closed: string[] = [];
  const close = (name: string) =>
    lanes.close(`/music/${name}`, () => {
      closed.push(name);
      return never();
    });
  const hanging = ['0', '1', '2', '3', 'in the queue'].map(close);
  lanes.stop();
  await Promise.all([...hanging, close('late')]);
  assertEquals(closed.sort(), ['0', '1', '2', '3', 'in the queue', 'late']);
  lanes.start();
  await assertRejects(
    () => lanes.close('/other/x', () => Promise.reject(new Error('broken'))),
    Error,
    'broken',
  );
});

Deno.test('after a stop nothing is opened, changed or removed, and a start ends that', async () => {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'melofon-stop-' }),
  );
  const song = `${root}/song`, other = `${root}/other`;
  const all = [
    () => openLibraryFileWith(song, { write: true, truncate: true }),
    () => chmodLibraryFile(song, 0o600),
    () => renameLibraryFile(song, other),
    () => removeLibraryFile(other),
  ];
  try {
    await Deno.writeTextFile(song, 'sound');
    await Deno.chmod(song, 0o644);
    setLibraries(librariesAt(root));
    stopLibraryCalls();
    const before = contents(root);
    assertThrows(throwIfLibraryStopped, DOMException, 'server stops');
    for (const one of all) {
      await assertRejects(() => one() as Promise<unknown>, DOMException);
    }
    assertEquals(contents(root), before);
    startLibraryCalls();
    throwIfLibraryStopped();
    (await openLibraryFileWith(song, { write: true, truncate: true })).close();
    await chmodLibraryFile(song, 0o600);
    await renameLibraryFile(song, other);
    assertEquals((await Deno.stat(other)).mode! & 0o777, 0o600);
    await removeLibraryFile(other);
    assertEquals(contents(root), {});
  } finally {
    startLibraryCalls();
    setLibraries([]);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('an opening from before the stop goes no further, even when the stop has ended', async () => {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'melofon-stop-' }),
  );
  const disk = diskCalls(root, 0);
  try {
    setLibraries(librariesAt(root));
    const opening = openLibraryFileWith(`${root}/song`, {
      createNew: true,
      write: true,
    });
    await disk.reachedBy(opening);
    stopLibraryCalls();
    await assertRejects(() => opening, DOMException, 'server stops');
    startLibraryCalls();
    disk.answer();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assertEquals(disk.calls.map(({ name }) => name), ['realPath /song']);
    assertEquals(contents(root), {});
  } finally {
    disk.restore();
    startLibraryCalls();
    setLibraries([]);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('what opens only after the stop has let go of everybody is closed again', async () => {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'melofon-stop-' }),
  );
  await Deno.writeTextFile(`${root}/song`, 'sound');
  const { open } = Deno, closed: string[] = [];
  const answer = Promise.withResolvers<void>();
  let begun = 0;
  const closing = <T extends { close(): unknown }>(name: string, file: T) => {
    const close = file.close.bind(file);
    return Object.assign(file, {
      close() {
        closed.push(name);
        return close();
      },
    });
  };
  Deno.open = async (...args) => {
    begun++;
    await answer.promise;
    return closing('to read', await open(...args));
  };
  try {
    setLibraries(librariesAt(root));
    const opening = openLibraryFile(`${root}/song`);
    const part = openingLibraryCall(`${root}/part`, async () => {
      begun++;
      await answer.promise;
      return closing('to write', await fs.open(`${root}/part`, 'wx'));
    });
    while (begun < 2) await new Promise((resolve) => setTimeout(resolve, 1));
    stopLibraryCalls();
    await assertRejects(() => opening, DOMException, 'server stops');
    await assertRejects(() => part, DOMException, 'server stops');
    answer.resolve();
    while (closed.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assertEquals(closed.sort(), ['to read', 'to write']);
  } finally {
    Deno.open = open;
    startLibraryCalls();
    setLibraries([]);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a stop does not make a picture look as if it were gone', async () => {
  const root = await Deno.makeTempDir({ prefix: 'melofon-stop-' });
  try {
    await Deno.writeTextFile(`${root}/cover.jpg`, 'picture');
    setLibraries(librariesAt(root));
    const there = await pictureSignature(`${root}/cover.jpg`);
    const gone = await pictureSignature(`${root}/gone.jpg`);
    assert(there !== gone);
    stopLibraryCalls();
    await assertRejects(
      () => pictureSignature(`${root}/cover.jpg`),
      DOMException,
      'server stops',
    );
  } finally {
    startLibraryCalls();
    setLibraries([]);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('native work ends at a stop with an abort, and not before', async () => {
  const work = endAtLibraryStop({
    sum: (a: number, b: number) => Promise.resolve(a + b),
    hang: never,
  }, ['sum', 'hang']);
  try {
    assertEquals(await work.sum(1, 2), 3);
    const hanging = work.hang();
    stopLibraryCalls();
    await assertRejects(() => hanging, DOMException, 'server stops');
  } finally {
    startLibraryCalls();
  }
});

const picture = async (width: number) =>
  new Uint8Array(
    await resizeImage(
      await Deno.readFile(
        'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
      ),
      width,
      width,
      'jpeg',
      90,
    ),
  );
const copyAll = async (from: string, to: string) => {
  const { success } = await new Deno.Command('cp', { args: ['-a', from, to] })
    .output();
  assert(success);
};

interface Home {
  store: Store;
  dataDir: string;
  library: LibraryRow;
  song: { id: string; albumId: string };
}
type Offer = (home: Home) => Promise<CandidateInput>;

/** One song with an old cover, photo and lyrics file, and one change to it:
 * accepted, but not written yet. */
async function accepted(offer: Offer) {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'melofon-stop-' }),
  );
  const live = `${root}/live`, folder = `${live}/music`;
  const album = `${folder}/Artist/Album`, dataDir = `${live}/data`;
  await Deno.mkdir(album, { recursive: true });
  await tagged(`${album}/song.mp3`, {
    TIT2: ' Artist - Tune (Official Video) ',
    TPE1: 'Artist',
    TPE2: 'Artist',
    TALB: 'Album',
  });
  await Deno.writeFile(`${album}/cover.png`, await picture(20));
  await Deno.writeFile(`${folder}/Artist/artist.png`, await picture(24));
  await Deno.writeTextFile(`${album}/song.TXT`, 'Old words');
  const store = await openStore(dataDir);
  const library = await createLibraries(store).add('Music', folder);
  await scanLibrary(store);
  const [{ id: songId, albumId }] = await store.catalog.scanFilesSnapshot();
  const song = { id: songId, albumId: albumId! };
  const [{ id }] = await store.candidates.addCandidates([
    await offer({ store, dataDir, library, song }),
  ]);
  await createDecisions(store, { dataDir }).accept(id);
  await store.close();
  await copyAll(live, `${root}/accepted`);
  return {
    folder,
    async start() {
      setLibraries(librariesAt(folder));
      startLibraryCalls();
      const store = await openStore(dataDir);
      const runner = await createLookupRunner({
        store,
        state: createState(store),
        dataDir,
        builtin: `${root}/no-lookups`,
      });
      return {
        written: () =>
          withinRunningTime(HANG_GUARD_MS, async (signal) => {
            for (;;) {
              signal.throwIfAborted();
              const now = (await store.candidates.proposal(id))!;
              if (now.publication.state === 'none') {
                return assertEquals(now.state, 'accepted');
              }
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
          }),
        async close() {
          await runner.close();
          await store.close();
        },
      };
    },
    async again() {
      await Deno.remove(live, { recursive: true });
      await copyAll(`${root}/accepted`, live);
    },
    async close() {
      setLibraries([]);
      startLibraryCalls();
      await Deno.remove(root, { recursive: true });
    },
  };
}

const fields = {
  title: {
    before: [' Artist - Tune (Official Video) '],
    after: ['Tune'],
    reason: 'title_cleanup' as const,
  },
};
const entries = [{
  synced: false,
  language: 'eng',
  lines: [{ text: 'New words' }],
}];
const OFFERS: Record<string, { offer: Offer; files: string[] }> = {
  'a tag fix': {
    files: ['cover.png', 'song.TXT', 'song.mp3', '../artist.png'],
    offer: async ({ song, library }) => ({
      entityType: 'song',
      entityId: song.id,
      kind: 'fields',
      source: 'fixture',
      confidence: 'medium',
      imageHash: await fieldFixHash(fields),
      imageExt: 'fields',
      libraryId: library.id,
      origin: song.id,
      details: { ruleVersion: 1, fields },
    }),
  },
  'an album cover': {
    files: ['cover.jpg', 'song.TXT', 'song.mp3', '../artist.png'],
    offer: async ({ song, library }) => {
      const { hash, ext } =
        (await writeCandidateImage(library, await picture(32), 'jpg'))!;
      return {
        entityType: 'album',
        entityId: song.albumId,
        kind: 'cover',
        source: 'fixture',
        confidence: 'strong',
        imageHash: hash,
        imageExt: ext,
        libraryId: library.id,
        origin: 'fixture',
      };
    },
  },
  'an artist photo': {
    files: ['cover.png', 'song.TXT', 'song.mp3', '../artist.jpg'],
    offer: async ({ dataDir }) => {
      const { hash, ext } = (await writeCandidateImage(
        { path: dataDir },
        await picture(36),
        'jpg',
      ))!;
      return {
        entityType: 'artist',
        entityId: await stableId('artist', 'Artist'),
        kind: 'cover',
        source: 'fixture',
        confidence: 'strong',
        imageHash: hash,
        imageExt: ext,
        libraryId: null,
        origin: 'https://fixture.test/photo',
      };
    },
  },
  lyrics: {
    files: ['cover.png', 'song.mp3', 'song.txt', '../artist.png'],
    offer: async ({ song, library }) => ({
      entityType: 'song',
      entityId: song.id,
      kind: 'lyrics',
      source: 'fixture',
      confidence: 'strong',
      imageHash: await lyricsCollectionHash(entries),
      imageExt: 'lyrics',
      libraryId: library.id,
      origin: 'https://fixture.test/lyrics',
      details: { lyrics: { origin: 'https://fixture.test/lyrics', entries } },
    }),
  },
};

for (const [what, { offer, files }] of Object.entries(OFFERS)) {
  Deno.test(`a stop at any step of writing ${what} leaves the files as a kill does, and the next start ends it`, async () => {
    const change = await accepted(offer);
    let disk = diskCalls(change.folder);
    try {
      let server = await change.start();
      await server.written();
      await server.close();
      disk.restore();
      const steps = disk.calls, complete = contents(change.folder);
      assertEquals(
        Object.keys(complete).sort(),
        files.map((name) => normalize(`Artist/Album/${name}`)).sort(),
      );
      assert(steps.some(({ name }) => name.startsWith('rename')));
      for (const held of differentCalls(steps)) {
        const at = `held: ${steps[held].name} (${held + 1} of ${steps.length})`;
        await change.again();
        disk = diskCalls(change.folder, held);
        server = await change.start();
        await disk.reachedBy(server.written());
        const begun = disk.calls.length;
        stopLibraryCalls();
        const closing = server.close();
        await disk.done();
        // What a kill at this moment would leave.
        const killed = contents(change.folder);
        await closing;
        disk.answer();
        await new Promise((resolve) => setTimeout(resolve, 5));
        assertEquals(contents(change.folder), killed, at);
        // music-metadata opens a file and looks at its size in one call of ours.
        const after = disk.calls.slice(begun).map(({ name }) => name);
        assertEquals(after.filter((name) => !name.startsWith('stat ')), [], at);
        disk.restore();
        server = await change.start();
        await server.written();
        await server.close();
        assertEquals(contents(change.folder), complete, at);
      }
    } finally {
      disk.restore();
      await change.close();
    }
  });
}

Deno.test('a stop at any step of an upload leaves a whole song or none, and the next start takes the part away', async () => {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'melofon-stop-' }),
  );
  const folder = `${root}/music`, song = `${folder}/New/song.mp3`;
  const bytes = crypto.getRandomValues(new Uint8Array(60_000));
  const settings = () => ({
    libraries: {
      listForWriting: () =>
        Promise.resolve([
          { id: 'music', name: 'Music', path: folder, available: true },
        ]),
    },
    state: {
      declare() {},
      getTyped: () => Promise.resolve(600),
    } as unknown as Pick<State, 'declare' | 'getTyped'>,
    media: endAtLibraryStop({
      probe: (path: string) => Deno.stat(path).then(() => ({ hasAudio: true })),
    }, ['probe']),
    scan: { request: () => Promise.resolve() } as unknown as Pick<
      ScanService,
      'request'
    >,
    link: (from: string, to: string) => Deno.link(from, to),
  });
  const empty = async () => {
    await Deno.remove(folder, { recursive: true }).catch(() => {});
    await Deno.mkdir(folder);
    setLibraries(librariesAt(folder));
    startLibraryCalls();
  };
  const put = (service: LibraryUpload) =>
    service.put({
      libraryId: 'music',
      path: 'New/song.mp3',
      body: new Blob([bytes]).stream(),
    });
  let disk: ReturnType<typeof diskCalls> | undefined;
  try {
    await empty();
    let service = await createLibraryUpload(settings());
    disk = diskCalls(folder);
    assertEquals((await put(service)).created, true);
    disk.restore();
    await service.close();
    const steps = disk.calls;
    assert(steps.filter(({ name }) => name.startsWith('link ')).length === 2);
    for (const held of differentCalls(steps)) {
      const at = `held: ${steps[held].name} (${held + 1} of ${steps.length})`;
      await empty();
      service = await createLibraryUpload(settings());
      disk = diskCalls(folder, held);
      const upload = put(service).then(() => 'stored', () => 'refused');
      await disk.reachedBy(upload);
      const begun = disk.calls.length;
      service.cancel();
      stopLibraryCalls();
      const closing = service.close();
      await disk.done();
      const killed = contents(folder);
      await closing;
      const answer = await upload;
      disk.answer();
      await new Promise((resolve) => setTimeout(resolve, 5));
      assertEquals(contents(folder), killed, at);
      assertEquals(disk.calls.slice(begun), [], at);
      disk.restore();
      startLibraryCalls();
      await (await createLibraryUpload(settings())).close();
      const left = Object.keys(contents(folder));
      if (left.length || answer === 'stored') {
        assertEquals(left, ['New/song.mp3'], at);
        assertEquals(await Deno.readFile(song), bytes, at);
      }
    }
  } finally {
    disk?.restore();
    startLibraryCalls();
    setLibraries([]);
    await Deno.remove(root, { recursive: true });
  }
});

for (const what of ['upload', 'picture']) {
  Deno.test(`a stop waits for no write that the kernel still works on: ${what}`, async () => {
    const root = await Deno.realPath(
      await Deno.makeTempDir({ prefix: 'melofon-stop-' }),
    );
    try {
      const { stdout, stderr } = await processOutput((signal) =>
        new Deno.Command(Deno.execPath(), {
          args: [
            'run',
            '--frozen',
            '--cached-only',
            '--allow-all',
            'tests/fixtures/hanging-write.ts',
            root,
            what,
          ],
          stdout: 'piped',
          stderr: 'piped',
          signal,
        }).output()
      );
      const text = new TextDecoder();
      assertEquals(
        text.decode(stdout),
        'ended, stopped: true\n',
        text.decode(stderr),
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test('a save that a stop ends behind an interrupted move is due at the next start', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-save-held-' });
  await Deno.mkdir(`${dir}/first`);
  const { plan } = await relocationLibrary(`${dir}/first`);
  const store = await openStore(`${dir}/first/db`);
  const waits = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<never>();
  try {
    const [{ id }] = await store.candidates.addCandidates([{
      entityType: 'album',
      entityId: plan.albumId,
      kind: 'cover',
      source: 'test',
      confidence: 'strong',
      imageHash: '0'.repeat(64),
      imageExt: 'png',
      libraryId: plan.libraryId,
      origin: 'test',
      details: {},
    }]);
    await store.candidates.accept(id);
    const runner = await createLookupRunner({
      store,
      state: createState(store),
      dataDir: dir,
      builtin: `${dir}/none`,
      save: () => (waits.resolve(), stop.promise),
    });
    await waits.promise;
    const closing = runner.close();
    stop.reject(new LibraryStopped());
    await closing;
    const [job] = await rawSql(store).all(
      `SELECT state, attempts::INT AS attempts, not_before <= now() AS due
      FROM lookup_jobs WHERE facts_hash = '${id}'`,
    );
    assertEquals(job, { state: 'waiting', attempts: 0, due: true });
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
