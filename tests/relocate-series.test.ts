import { assert, assertEquals } from '@std/assert';
import { dirname } from 'node:path';
import { createLibraries } from '../src/libraries.ts';
import { createMedia } from '../src/media.ts';
import type { RelocationStep } from '../src/relocate.ts';
import { scanLibrary } from '../src/scan.ts';
import { openStore } from '../src/store/index.ts';
import type { NewRelocation } from '../src/store/relocations.ts';
import { rawSql } from '../src/store/testing.ts';
import { writeTags } from '../src/tags.ts';
import { pictured } from './helpers/pictured.ts';
import { randomFrom } from './helpers/random-library.ts';
import { engineFor, places, tree } from './helpers/relocation-library.ts';

/** More of them: `RELOCATION_SEEDS=9-400`. */
const [from, to] = (Deno.env.get('RELOCATION_SEEDS') ?? '1-8').split('-').map(
  Number,
);
const media = createMedia();

for (let seed = from; seed <= to; seed++) {
  Deno.test(`moves, undos, kills and another program lose no file and no song (seed ${seed})`, async () => {
    const random = randomFrom(seed);
    const pick = <T>(values: readonly T[]): T =>
      values[Math.floor(random() * values.length)];
    const dir = await Deno.makeTempDir({ prefix: 'melofon-relocate-series-' });
    const root = `${dir}/music`;
    await Deno.mkdir(root);
    const store = await openStore(`${dir}/db`);
    const log: string[] = [];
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
    async function keyOf(path: string): Promise<string> {
      if (/\.(lrc|txt)$/.test(path)) return await Deno.readTextFile(path);
      // The other program calls some of its texts songs.
      const sound = await media.fingerprint(path).catch(() => null);
      return sound?.fingerprint ?? await Deno.readTextFile(path);
    }
    const everything = async () => Object.keys((await tree(root)).files);
    const folders = ['A', 'A/One', 'A/One/CD1', 'B', 'B/two', 'b', 'Inbox', ''];
    const names = [
      '01 x',
      '02 y',
      '1-01 z',
      'X',
      'x',
      'caf\u00e9',
      'cafe\u0301',
    ];
    const place = (folder: string, name: string) =>
      folder ? `${folder}/${name}` : name;
    async function addSong(path: string) {
      await Deno.mkdir(dirname(`${root}/${path}`), { recursive: true });
      await pictured(`${root}/${path}`, undefined, [
        ['TIT2', `Title ${songs}`],
        ['TPE1', 'Mira'],
        ['TALB', pick(['One', 'Two'])],
      ]);
      const { size } = await Deno.stat(`${root}/${path}`);
      // One frame less than the one before, so that each has its own sound.
      await Deno.truncate(`${root}/${path}`, size - 420 * ++songs);
      const key = await keyOf(`${root}/${path}`);
      assert(!alive.has(key), 'a song of its own');
      alive.add(key);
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
    const free = async (path: string) =>
      !await Deno.lstat(`${root}/${path}`).catch(() => null);

    const foreign: Record<string, () => Promise<void>> = {
      async adds() {
        const path = place(
          pick(folders),
          `${pick(names)}${pick(['.lrc', '.txt', '.mp3'])}`,
        );
        if (await free(path)) await addText(path);
      },
      async renames() {
        const path = pick(await everything());
        const to = place(pick(folders), `renamed ${++count}.${path.slice(-3)}`);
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
    /** At most one thing happens at a step, so that a kill meets every order. */
    const engine = (busy: boolean, killed: PromiseWithResolvers<void>) =>
      engineFor(store, {
        async step(step: RelocationStep) {
          if (busy && random() < 0.15) {
            const name = pick(Object.keys(foreign));
            log.push(`  ${step}: another program ${name}`);
            await foreign[name]();
          }
          if (busy && random() < 0.06) {
            log.push(`  ${step}: killed`);
            killed.resolve();
            // Nothing runs after a kill, not even what cleans up.
            await new Promise(() => {});
          }
        },
      });
    const alone = Promise.withResolvers<void>();

    async function scan() {
      const leave = await engine(false, alone).settle();
      assertEquals(leave, []);
      await scanLibrary(store, media, undefined, undefined, { mode: 'quick' });
    }
    async function plan(): Promise<NewRelocation | null> {
      const known = await rawSql(store).all<
        { id: string; path: string; album_id: string; library_id: string }
      >('SELECT id, path, album_id, library_id FROM files ORDER BY id');
      if (!known.length) return null;
      const { album_id: albumId, library_id: libraryId } = pick(known);
      const folder = pick(['A/One', 'C/New', 'C/Other (1999)', 'B/Two', 'D']);
      const files: NewRelocation['files'] = [];
      for (const song of known.filter((song) => song.album_id === albumId)) {
        const old = song.path.slice(root.length + 1);
        const stem = `${folder}/${pick(names)} ${files.length}`;
        files.push({ kind: 'song', songId: song.id, old, new: `${stem}.mp3` });
        const lyrics = `${old.slice(0, -4)}.lrc`;
        if (!await free(lyrics)) {
          files.push({
            kind: 'lyrics',
            songId: song.id,
            old: lyrics,
            new: `${stem}.lrc`,
          });
        }
      }
      return {
        id: `plan ${++count}`,
        albumId,
        libraryId,
        otherAccess: false,
        files,
      };
    }
    /** The song's ID belongs to its sound, wherever the file is. */
    async function songKeys() {
      const keys = new Map<string, string>();
      for (const [id, path] of Object.entries(await places(store, root))) {
        keys.set(id, await keyOf(`${root}/${path}`));
      }
      return keys;
    }

    const ours: Record<string, () => Promise<void>> = {
      async move() {
        const next = await plan();
        if (!next) return;
        const killed = Promise.withResolvers<void>();
        const mover = engine(true, killed);
        await mover.add(next);
        const end = await Promise.race([mover.move(next.id), killed.promise]);
        log.push(
          `  ${
            end ? `${end.state} ${end.target} ${end.problem?.code}` : 'cut off'
          }`,
        );
      },
      async undo() {
        const done = await rawSql(store).all<{ id: string }>(
          `SELECT id FROM relocations WHERE state = 'done' AND target = 'new'
          ORDER BY seq`,
        );
        if (!done.length) return;
        const { id } = pick(done);
        const killed = Promise.withResolvers<void>();
        const mover = engine(true, killed);
        await mover.addUndo(id);
        const end = await Promise.race([mover.move(id), killed.promise]);
        log.push(
          `  ${
            end ? `${end.state} ${end.target} ${end.problem?.code}` : 'cut off'
          }`,
        );
      },
      scan,
      async save() {
        // Saves take turns with moves, so an unfinished one ends first.
        await engine(false, alone).settle();
        const path = pick(Object.values(await places(store, root)));
        if (!path || await free(path)) return;
        await writeTags(`${root}/${path}`, {
          text: { title: [`Saved ${++count}`] },
        }).catch(() => {});
      },
      async upload() {
        const path = place(pick(folders), `upload ${++count}.mp3`);
        if (await free(path)) await addSong(path);
      },
      async another() {
        const name = pick(Object.keys(foreign));
        log.push(`  another program ${name}`);
        await foreign[name]();
      },
    };

    try {
      await createLibraries(store).add('Music', root);
      for (let n = 0; n < 6; n++) {
        const folder = pick(folders);
        const name = `${pick(names)} ${n}`;
        await addSong(place(folder, `${name}.mp3`));
        if (random() < 0.4) await addText(place(folder, `${name}.lrc`));
        if (random() < 0.3) await addText(place(folder, `other ${n}.txt`));
      }
      await scan();
      const identities = await songKeys();

      for (let round = 0; round < 14; round++) {
        const name = pick(['move', 'move', 'move', ...Object.keys(ours)]);
        log.push(name);
        await ours[name]();
      }
      log.push('end');
      const last = engine(false, alone);
      while (await last.next()) { /* what a kill left waiting */ }
      await scan();
      await scan();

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
        if (gone.has(key) || twice.has(key) || replaced.has(id)) continue;
        assertEquals(now.get(id), key, `song ${id}`);
      }
      assertEquals(
        await rawSql(store).all(
          `SELECT id FROM relocations WHERE state = 'waiting'`,
        ),
        [],
      );
    } catch (error) {
      console.log(`seed ${seed}\n${log.join('\n')}`);
      throw error;
    } finally {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}
