// A scanned library with one album that has everything a move has to keep: two
// songs, lyrics, a cover, a file that nobody knows, a star, a play and a
// playlist.
import { encodeHex } from '@std/encoding/hex';
import { createAnnotation } from '../../src/annotation.ts';
import { createLibraries } from '../../src/libraries.ts';
import { setLibraries } from '../../src/library-files.ts';
import { createListens } from '../../src/listens.ts';
import { createMedia } from '../../src/media.ts';
import { createPlaylists } from '../../src/playlists.ts';
import { createRelocations } from '../../src/relocate.ts';
import { scanLibrary } from '../../src/scan.ts';
import { openStore, type Store } from '../../src/store/index.ts';
import type { NewRelocation } from '../../src/store/relocations.ts';
import { rawSql } from '../../src/store/testing.ts';
import { createTurn } from '../../src/turn.ts';
import { seedFirstUser } from '../../src/users.ts';

const album = 'tests/fixtures/library/Fixture Artist/Fixture Album';
export const FIRST = `${album}/01 - First Song.mp3`;
export const SECOND = `${album}/02 - Second Song.mp3`;

/** For whoever works on files that somebody else moves or deletes. */
export function ignoreGone(error: unknown): null {
  if (error instanceof Deno.errors.NotFound) return null;
  throw error;
}

/** Every file below a folder with its content, and every folder with its
 * permissions. What Melofon keeps for itself is told apart. */
export async function tree(root: string) {
  const files: Record<string, string> = {};
  const folders: Record<string, number> = {};
  const own: string[] = [];
  async function visit(path: string) {
    for await (const entry of Deno.readDir(`${root}/${path}`)) {
      const place = `${path}${entry.name}`;
      // Files can go while this looks.
      const info = await Deno.lstat(`${root}/${place}`).catch(ignoreGone);
      if (!info) continue;
      if (info.isDirectory) {
        if (place !== '.melofon') folders[place] = info.mode! & 0o7777;
        await visit(`${place}/`).catch(ignoreGone);
      } else if (place.startsWith('.melofon/')) own.push(place);
      else {
        const bytes = info.isSymlink
          ? new TextEncoder().encode(await Deno.readLink(`${root}/${place}`))
          : await Deno.readFile(`${root}/${place}`).catch(ignoreGone);
        if (!bytes) continue;
        files[place] = encodeHex(
          new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        );
      }
    }
  }
  await visit('');
  for (const path of Object.keys(folders)) {
    if (path.startsWith('.melofon')) delete folders[path];
  }
  return { files, folders, own };
}

type Engine = Parameters<typeof createRelocations>[0];

export function engineFor(store: Store, options: Partial<Engine> = {}) {
  const engine = createRelocations({
    store,
    media: createMedia(),
    writes: createTurn(),
    folders: (_root, work) => work(),
    ...options,
  });
  /** As the start of the server does it. Tests have several stores. */
  const know = async () =>
    setLibraries(await store.catalog.forWriting.listLibraries());
  const known =
    <A extends unknown[], R>(work: (...args: A) => Promise<R>) =>
    async (...args: A) => {
      await know();
      return await work(...args);
    };
  return {
    ...engine,
    next: known(engine.next),
    settle: known(engine.settle),
    addUndo: known(engine.addUndo),
    announce: known(engine.announce),
    saveAfterInterrupted: known(engine.saveAfterInterrupted),
    /** Moves what waits, up to this one, and tells how it ended. */
    async move(id: string, signal?: AbortSignal) {
      await know();
      for (;;) {
        const moved = await engine.next(signal);
        if (!moved || moved.id === id) break;
      }
      return await store.relocations.get(id);
    },
  };
}

export async function relocationLibrary(
  dir: string,
): Promise<{ root: string; plan: NewRelocation }> {
  const root = `${dir}/music`;
  await Deno.mkdir(`${root}/Inbox/in`, { recursive: true });
  await Deno.copyFile(FIRST, `${root}/Inbox/in/a.mp3`);
  await Deno.copyFile(SECOND, `${root}/Inbox/in/b.mp3`);
  await Deno.writeTextFile(`${root}/Inbox/in/a.lrc`, '[00:00.00]One\n');
  await Deno.writeTextFile(`${root}/Inbox/in/cover.jpg`, 'cover');
  await Deno.chmod(`${root}/Inbox/in`, 0o2750);
  const store = await openStore(`${dir}/db`);
  try {
    const library = await createLibraries(store).add('Music', root);
    await scanLibrary(store, createMedia());
    const songs = await rawSql(store).all<
      { id: string; path: string; album_id: string }
    >('SELECT id, path, album_id FROM files ORDER BY path');
    const [a, b] = songs;
    await seedFirstUser(store, {
      dataDir: '',
      listen: undefined,
      user: 'mira',
      password: 'x',
      secret: 'test-secret',
    });
    await createAnnotation(store).star('mira', a.id);
    await createAnnotation(store).star('mira', a.album_id);
    await createAnnotation(store).setRating('mira', b.id, 4);
    await createListens(store).record('mira', a.id, { source: 'test' });
    await createPlaylists(store).create('mira', 'Tide', [b.id, a.id]);
    return {
      root,
      plan: {
        id: 'plan',
        albumId: a.album_id,
        libraryId: library.id,
        otherAccess: false,
        files: [
          {
            kind: 'song',
            songId: a.id,
            old: 'Inbox/in/a.mp3',
            new: 'Mira/Tide (2011)/01 One.mp3',
          },
          {
            kind: 'lyrics',
            songId: a.id,
            old: 'Inbox/in/a.lrc',
            new: 'Mira/Tide (2011)/01 One.lrc',
          },
          {
            kind: 'song',
            songId: b.id,
            old: 'Inbox/in/b.mp3',
            new: 'Mira/Tide (2011)/02 Two.mp3',
          },
          {
            kind: 'picture',
            songId: null,
            old: 'Inbox/in/cover.jpg',
            new: 'Mira/Tide (2011)/cover.jpg',
          },
        ],
      },
    };
  } finally {
    await store.close();
  }
}

/** What people have attached to the songs, and where the catalog finds them. */
export async function belongings(store: Store) {
  const rows = (sql: string) => rawSql(store).all(sql);
  return {
    songs: await rows(`SELECT f.id, f.album_id FROM files f ORDER BY f.id`),
    stars: await rows('SELECT target_id FROM star_events ORDER BY seq'),
    ratings: await rows('SELECT target_id, rating FROM ratings'),
    listens: await rows('SELECT track_id FROM listens'),
    playlist: await rows(
      'SELECT track_id, position FROM playlist_tracks ORDER BY position',
    ),
  };
}

/** Both tables that tell a song's place, which have to agree. */
export async function places(store: Store, root: string) {
  const rows = await rawSql(store).all<
    { id: string; path: string; rel_path: string }
  >(`SELECT f.id, f.path, i.rel_path FROM files f
    JOIN file_identity i ON i.id = f.id WHERE i.present ORDER BY f.path`);
  return Object.fromEntries(rows.map(({ id, path, rel_path }) => {
    if (path !== `${root}/${rel_path}`) {
      throw new Error(`The catalog has two places: ${path}, ${rel_path}`);
    }
    return [id, rel_path];
  }));
}
