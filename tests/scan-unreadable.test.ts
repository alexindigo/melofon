import { assert, assertEquals, assertRejects } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import { createLogger } from '../src/logging.ts';
import { scanLibrary } from '../src/scan.ts';
import type { ScanMode } from '../src/store/scan.ts';
import { openStore } from '../src/store/index.ts';
import {
  acquire,
  AcquisitionError,
  isCancelled,
  isReadFailure,
} from '../src/acquisition.ts';
import { tagged } from './helpers/tagged.ts';

/** Two artists, each with two different covers, photos and lyrics files, so
 * that a scan stores a choice for every one of them. */
async function setup() {
  const dir = await Deno.makeTempDir({ prefix: 'scan-unreadable-' });
  const root = `${dir}/music`;
  const store = await openStore(`${dir}/db`);
  const text = (path: string, value: string) =>
    Deno.writeTextFile(`${root}/${path}`, value);
  for (const name of ['Amber', 'Zeta']) {
    await Deno.mkdir(`${root}/${name}/Album`, { recursive: true });
    await tagged(`${root}/${name}/Album/song.mp3`, {
      TIT2: `${name} song`,
      TPE1: name,
      TPE2: name,
      TALB: `${name} album`,
    });
    for (const ext of ['jpg', 'png']) {
      await text(`${name}/artist.${ext}`, `${name} photo ${ext}`);
      await text(`${name}/Album/cover.${ext}`, `${name} cover ${ext}`);
    }
    await text(`${name}/Album/song.lrc`, `[00:01.00]${name} timed words`);
    await text(`${name}/Album/song.txt`, `${name} other words`);
  }
  await createLibraries(store).add('Fixture', root);
  const log = createLogger({ sinks: { stdout() {}, stderr() {} } });
  const scan = (mode: ScanMode = 'full', signal?: AbortSignal) =>
    scanLibrary(store, undefined, log, undefined, { mode, signal });
  assertEquals((await scan()).files, 2);
  const songs = await store.catalog.scanFilesSnapshot();
  const songOf = (name: string) =>
    songs.find((song) => song.rel.startsWith(name))!;
  const stored = async (name: string) => {
    const { id, albumId, artistId } = songOf(name);
    return {
      cover: await store.candidates.candidatesFor('album', albumId!),
      photo: await store.candidates.candidatesFor('artist', artistId!),
      lyrics: await store.candidates.candidatesFor('song', id),
    };
  };
  for (const name of ['Amber', 'Zeta']) {
    const all = await stored(name);
    assertEquals([all.cover.length, all.photo.length, all.lyrics.length], [
      2,
      2,
      2,
    ]);
  }
  return {
    dir,
    root,
    store,
    scan,
    stored,
    text,
    async hasLyrics(name: string) {
      const id = songOf(name).id;
      return (await store.catalog.scanFilesSnapshot())
        .find((song) => song.id === id)!.hasLyrics;
    },
    skipped: () =>
      log.records({ limit: 1000 }).records
        .filter((record) => record.event === 'scan_skipped')
        .map((record) => record.fields.path),
    /** Everything of the later artist is different on disk now. */
    async changeZeta() {
      await text('Zeta/artist.png', 'Zeta photo new');
      await text('Zeta/Album/cover.png', 'Zeta cover new');
      await text('Zeta/Album/song.txt', 'Zeta new words');
    },
    async close() {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

const hashes = (all: Record<string, { imageHash: string }[]>) =>
  Object.values(all).map((rows) => rows.map((row) => row.imageHash).sort());

for (const mode of ['full', 'quick'] as const) {
  for (
    const [kind, file] of [
      ['lyrics', 'Amber/Album/song.txt'],
      ['photo', 'Amber/artist.jpg'],
      ['cover', 'Amber/Album/cover.png'],
    ] as const
  ) {
    Deno.test(`scan ${mode}: an unreadable ${kind} file is skipped, keeps what is stored, and later ones go on`, async () => {
      const f = await setup();
      const path = `${f.root}/${file}`;
      try {
        const before = await f.stored('Amber');
        const zeta = hashes(await f.stored('Zeta'));
        await Deno.chmod(path, 0);
        await f.changeZeta();
        assertEquals((await f.scan(mode)).files, 2);
        assertEquals(await f.stored('Amber'), before);
        assertEquals(f.skipped(), [path]);
        // Every kind of the later artist's choices follows its new files.
        const after = hashes(await f.stored('Zeta'));
        for (const [index, rows] of after.entries()) {
          assertEquals(rows.length, 2);
          assert(rows.join() !== zeta[index].join());
        }
        await Deno.chmod(path, 0o600);
        await f.scan(mode);
        assertEquals(await f.stored('Amber'), before);
        // Really gone is something else: there is no choice left.
        await Deno.remove(path);
        await f.scan(mode);
        assertEquals((await f.stored('Amber'))[kind], []);
        assertEquals(f.skipped(), [path]);
      } finally {
        await Deno.chmod(path, 0o600).catch(() => {});
        await f.close();
      }
    });
  }
}

Deno.test('scan: a song keeps its lyrics mark while its only lyrics file is unreadable', async () => {
  const f = await setup();
  const path = `${f.root}/Amber/Album/song.lrc`;
  try {
    await Deno.remove(`${f.root}/Amber/Album/song.txt`);
    await f.scan();
    assertEquals(await f.hasLyrics('Amber'), true);
    for (const mode of ['quick', 'full'] as const) {
      await Deno.chmod(path, 0);
      await f.scan(mode);
      assertEquals(await f.hasLyrics('Amber'), true);
    }
    await Deno.remove(path);
    await f.scan();
    assertEquals(await f.hasLyrics('Amber'), false);
  } finally {
    await Deno.chmod(path, 0o600).catch(() => {});
    await f.close();
  }
});

Deno.test('scan: an artist folder that cannot be listed any more keeps its stored photos', async () => {
  const f = await setup();
  const folder = `${f.root}/Amber`;
  const replace = f.store.catalog.replaceCatalog;
  try {
    const before = await f.stored('Amber');
    f.store.catalog.replaceCatalog = async (input) => {
      const result = await replace(input);
      await Deno.chmod(folder, 0o300);
      return result;
    };
    assertEquals((await f.scan()).files, 2);
    assertEquals((await f.stored('Amber')).photo, before.photo);
    assertEquals(f.skipped(), [folder]);
  } finally {
    f.store.catalog.replaceCatalog = replace;
    await Deno.chmod(folder, 0o700);
    await f.close();
  }
});

Deno.test('scan: a library that cannot store choices keeps the ones it has', async () => {
  const f = await setup();
  try {
    const amber = await f.stored('Amber');
    const zeta = await f.stored('Zeta');
    // Neither writable nor read-only: its own folder is a file now.
    await Deno.remove(`${f.root}/.melofon`, { recursive: true });
    await Deno.writeTextFile(`${f.root}/.melofon`, '');
    assertEquals((await f.scan()).files, 2);
    assertEquals(await f.stored('Amber'), amber);
    assertEquals(await f.stored('Zeta'), zeta);
    assertEquals(f.skipped(), [f.root]);
  } finally {
    await f.close();
  }
});

for (
  const [kind, file] of [
    ['lyrics', 'Amber/Album/song.txt'],
    ['cover', 'Amber/Album/cover.png'],
    ['photo', 'Amber/artist.jpg'],
  ] as const
) {
  for (
    const [name, failure] of [
      ['aborted', () => new DOMException('stopped', 'AbortError')],
      ['failed', () => new Deno.errors.PermissionDenied('stopped')],
    ] as const
  ) {
    Deno.test(`scan: a ${kind} read that ${name} because of a cancellation is no unreadable file`, async () => {
      const f = await setup();
      const path = `${f.root}/${file}`;
      const { lstat, readFile } = Deno;
      const abort = new AbortController();
      const interrupted = (target: string | URL) => {
        if (String(target) !== path) return false;
        abort.abort(new Error('cancelled'));
        return true;
      };
      try {
        const before = [await f.stored('Amber'), await f.stored('Zeta')];
        const songs = await f.store.catalog.scanFilesSnapshot();
        // Lyrics files are looked at first, pictures are read at once.
        if (kind === 'lyrics') {
          Deno.lstat = (target) =>
            interrupted(target) ? Promise.reject(failure()) : lstat(target);
        } else {
          Deno.readFile = (target, options) =>
            interrupted(target)
              ? Promise.reject(failure())
              : readFile(target, options);
        }
        await assertRejects(
          () => f.scan('full', abort.signal),
          Error,
          'cancelled',
        );
        assertEquals(f.skipped(), []);
        assertEquals([await f.stored('Amber'), await f.stored('Zeta')], before);
        assertEquals(await f.store.catalog.scanFilesSnapshot(), songs);
      } finally {
        Object.assign(Deno, { lstat, readFile });
        await f.close();
      }
    });
  }
}

Deno.test('scan: database errors and cancellation in the picture and lyrics steps still end it', async () => {
  const f = await setup();
  const replaceLocal = f.store.candidates.replaceLocal;
  try {
    for (const target of ['album', 'song', 'artist']) {
      const isTarget = (args: Parameters<typeof replaceLocal>) =>
        (args[3] ?? (args[2] === 'lyrics' ? 'song' : 'album')) === target;
      f.store.candidates.replaceLocal = (...args) =>
        isTarget(args)
          ? Promise.reject(new Error(`database failed: ${target}`))
          : replaceLocal(...args);
      await assertRejects(() => f.scan(), Error, `database failed: ${target}`);
      const abort = new AbortController();
      f.store.candidates.replaceLocal = (...args) => {
        if (isTarget(args)) abort.abort(new Error(`cancelled: ${target}`));
        return replaceLocal(...args);
      };
      await assertRejects(
        () =>
          f.scan('full', abort.signal).then(() =>
            abort.signal.throwIfAborted()
          ),
        Error,
        `cancelled: ${target}`,
      );
    }
  } finally {
    f.store.candidates.replaceLocal = replaceLocal;
    await f.close();
  }
});

Deno.test('acquisition: a failed read keeps its path and cause; storage errors are told from others', async () => {
  assertEquals(await acquire('song', () => Promise.resolve(3)), 3);
  const cause = new Error('Input/output error');
  const error = await assertRejects(
    () => acquire('song', () => Promise.reject(cause)),
    AcquisitionError,
  );
  assertEquals([error.path, error.cause], ['song', cause]);
  // A cancelled read says nothing about the file.
  const aborted = new DOMException('stopped', 'AbortError');
  assertEquals(
    await acquire('song', () => Promise.reject(aborted)).catch((e) => e),
    aborted,
  );
  assertEquals([aborted, cause, null].map(isCancelled), [true, false, false]);
  for (const code of ['EACCES', 'ENOENT', 'EIO', 'ESTALE', 'ENOTCONN']) {
    assert(isReadFailure(Object.assign(new Error(), { code })));
  }
  assert(isReadFailure(new Deno.errors.NotFound()));
  for (
    const other of [
      new Error('Truncated metadata'),
      aborted,
      Object.assign(new Error(), { code: 'EMFILE' }),
      null,
      'text',
    ]
  ) assert(!isReadFailure(other));
});
