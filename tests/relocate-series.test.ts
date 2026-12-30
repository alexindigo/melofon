import { assertEquals } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import { createMedia } from '../src/media.ts';
import type { RelocationStep } from '../src/relocate.ts';
import { scanLibrary } from '../src/scan.ts';
import { openStore } from '../src/store/index.ts';
import type { NewRelocation } from '../src/store/relocations.ts';
import { rawSql } from '../src/store/testing.ts';
import { writeTags } from '../src/tags.ts';
import { otherProgram } from './helpers/other-program.ts';
import { randomFrom } from './helpers/random-library.ts';
import { engineFor, places } from './helpers/relocation-library.ts';

/** More of them: `RELOCATION_SEEDS=9-400`. */
const [from, to] = (Deno.env.get('RELOCATION_SEEDS') ?? '1-8').split('-').map(
  Number,
);
const media = createMedia();

for (let seed = from; seed <= to; seed++) {
  Deno.test(`moves, undos, kills and another program lose no file and no song (seed ${seed})`, async () => {
    const random = randomFrom(seed);
    const dir = await Deno.makeTempDir({ prefix: 'melofon-relocate-series-' });
    const root = `${dir}/music`;
    await Deno.mkdir(root);
    const store = await openStore(`${dir}/db`);
    const log: string[] = [];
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
    const other = otherProgram({
      root,
      store,
      media,
      random,
      folders,
      names,
      suffixes: ['.lrc', '.txt', '.mp3'],
    });
    const { pick, place, free, addText } = other;
    const addSong = (path: string) =>
      other.addSong(path, [
        ['TIT2', `Title ${other.next()}`],
        ['TPE1', 'Mira'],
        ['TALB', pick(['One', 'Two'])],
      ]);
    /** At most one thing happens at a step, so that a kill meets every order. */
    const engine = (busy: boolean, killed: PromiseWithResolvers<void>) =>
      engineFor(store, {
        async step(step: RelocationStep) {
          if (busy && random() < 0.15) {
            const name = pick(Object.keys(other.actions));
            log.push(`  ${step}: another program ${name}`);
            await other.actions[name]();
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
        id: `plan ${other.next()}`,
        albumId,
        libraryId,
        otherAccess: false,
        files,
      };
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
          text: { title: [`Saved ${other.next()}`] },
        }).catch(() => {});
      },
      async upload() {
        const path = place(pick(folders), `upload ${other.next()}.mp3`);
        if (await free(path)) await addSong(path);
      },
      async another() {
        const name = pick(Object.keys(other.actions));
        log.push(`  another program ${name}`);
        await other.actions[name]();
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
      const identities = await other.songKeys();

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

      await other.check(identities);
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
