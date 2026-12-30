// A library that another program changes whenever it wants, and the account of
// what must still be there in the end.
import { assert, assertEquals } from '@std/assert';
import { dirname } from 'node:path';
import type { Media } from '../../src/media.ts';
import type { Store } from '../../src/store/index.ts';
import { rawSql } from '../../src/store/testing.ts';
import { pictured } from './pictured.ts';
import { places, tree } from './relocation-library.ts';

export function otherProgram(options: {
  root: string;
  store: Store;
  media: Pick<Media, 'fingerprint'>;
  random: () => number;
  /** Where it puts files, and what it calls them. */
  folders: readonly string[];
  names: readonly string[];
  suffixes: readonly string[];
}) {
  const { root, store, media, random } = options;
  let count = 0, songs = 0;
  /** What each file is, whatever its name: the sound of a song, or a text. */
  const alive = new Set<string>();
  /** Another program deleted these, or saved something else over them. They
   * may still be there, if they had two names just then. */
  const gone = new Set<string>();
  /** The other program renamed one of two names a file had just then. It has
   * both from now on, as two entries of one file. */
  const twice = new Set<string>();
  /** Something else has the place at which the catalog knows these songs. A
   * scan takes that for the song, as it always did. */
  const replaced = new Set<string>();

  const pick = <T>(values: readonly T[]): T =>
    values[Math.floor(random() * values.length)];
  const place = (folder: string, name: string) =>
    folder ? `${folder}/${name}` : name;
  const free = async (path: string) =>
    !await Deno.lstat(`${root}/${path}`).catch(() => null);
  const everything = async () => Object.keys((await tree(root)).files);

  async function keyOf(path: string): Promise<string> {
    if (/\.(lrc|txt|cue|jpg)$/.test(path)) return await Deno.readTextFile(path);
    // The other program calls some of its texts songs.
    const sound = await media.fingerprint(path).catch(() => null);
    return sound?.fingerprint ?? await Deno.readTextFile(path);
  }
  /** A song that sounds like no other. */
  async function newSong(tags: [string, string][]): Promise<Uint8Array> {
    const path = `${dirname(root)}/new song.mp3`;
    await pictured(path, undefined, tags);
    const { size } = await Deno.stat(path);
    // One frame less than the one before, so that each has its own sound.
    await Deno.truncate(path, size - 420 * ++songs);
    const key = await keyOf(path);
    assert(!alive.has(key), 'a song of its own');
    alive.add(key);
    return await Deno.readFile(path);
  }
  async function addSong(path: string, tags: [string, string][]) {
    await Deno.mkdir(dirname(`${root}/${path}`), { recursive: true });
    await Deno.writeFile(`${root}/${path}`, await newSong(tags), {
      createNew: true,
    });
  }
  async function addText(path: string) {
    await Deno.mkdir(dirname(`${root}/${path}`), { recursive: true });
    const [song] = await rawSql(store).all<{ id: string }>(
      `SELECT id FROM files WHERE path = '${root}/${path}'`,
    );
    if (song) replaced.add(song.id);
    const text = `file ${++count}`;
    await Deno.writeTextFile(`${root}/${path}`, text, { createNew: true });
    alive.add(text);
  }

  const actions: Record<string, () => Promise<void>> = {
    async adds() {
      const path = place(
        pick(options.folders),
        `${pick(options.names)}${pick(options.suffixes)}`,
      );
      if (await free(path)) await addText(path);
    },
    async renames() {
      const path = pick(await everything());
      const to = place(
        pick(options.folders),
        `renamed ${++count}.${path?.slice(-3)}`,
      );
      if (!path) return;
      await Deno.mkdir(dirname(`${root}/${to}`), { recursive: true });
      if ((await Deno.lstat(`${root}/${path}`)).nlink! > 1) {
        twice.add(await keyOf(`${root}/${path}`));
      }
      await Deno.rename(`${root}/${path}`, `${root}/${to}`);
    },
    async deletes() {
      const path = pick(await everything());
      if (!path) return;
      gone.add(await keyOf(`${root}/${path}`));
      await Deno.remove(`${root}/${path}`);
    },
    async takes() {
      const [wanted] = await store.relocations.unfinished();
      if (!wanted) return;
      const { files } = (await store.relocations.get(wanted))!;
      if (!files.length) return;
      const path = pick([pick(files).new, pick(files).old]);
      if (await free(path)) await addText(path);
    },
    async cleans() {
      const moving = `${root}/.melofon/moving`;
      if (await free('.melofon/moving')) return;
      for await (const { name } of Deno.readDir(moving)) {
        const path = `${moving}/${name}`;
        if ((await Deno.lstat(path)).nlink === 1) gone.add(await keyOf(path));
      }
      await Deno.remove(`${root}/.melofon`, { recursive: true });
    },
  };

  /** The song's ID belongs to its sound, wherever the file is. */
  async function songKeys(): Promise<Map<string, string>> {
    const keys = new Map<string, string>();
    for (const [id, path] of Object.entries(await places(store, root))) {
      keys.set(id, await keyOf(`${root}/${path}`));
    }
    return keys;
  }

  return {
    pick,
    place,
    free,
    next: () => ++count,
    newSong,
    addSong,
    addText,
    actions,
    songKeys,
    /** Whether nothing but Melofon had its hands on this song. */
    isKept: (id: string, key: string) =>
      !gone.has(key) && !twice.has(key) && !replaced.has(id),
    /** Every file exactly once, nothing aside, and every song with its ID. */
    async check(identities: Map<string, string>) {
      const { files, own } = await tree(root);
      assertEquals(own, [], 'nothing is left aside');
      const found = new Map<string, string[]>();
      for (const path of Object.keys(files)) {
        const key = await keyOf(`${root}/${path}`);
        found.set(key, [...found.get(key) ?? [], path]);
      }
      for (const key of alive) {
        const paths = found.get(key) ?? [];
        if (gone.has(key)) continue;
        assert(paths.length >= 1, `${key} is lost`);
        assert(
          paths.length === 1 || twice.has(key),
          `${key} is there twice: ${paths}`,
        );
      }
      for (const key of found.keys()) assert(alive.has(key), `${key} is new`);
      const now = await songKeys();
      for (const [id, key] of identities) {
        if (this.isKept(id, key)) {
          assertEquals(now.get(id), key, `song ${id}`);
        }
      }
    },
  };
}
