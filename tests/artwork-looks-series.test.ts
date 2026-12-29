import { dirname } from 'node:path';
import { assert, assertEquals } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import type { ArtworkRef } from '../src/artwork.ts';
import {
  candidateImagePath,
  pictureSignature,
  writeCandidateImage,
} from '../src/images.ts';
import { rawSql } from '../src/store/testing.ts';
import { artworkLibrary, picture } from './helpers/artwork-library.ts';
import { queueClock } from './helpers/queue-clock.ts';
import {
  bringBack,
  exists,
  fileChanges,
  randomFrom,
} from './helpers/random-library.ts';
import { missingArtwork } from './helpers/whole-library-artwork.ts';

/** More of them: `ARTWORK_SEEDS=4-27`. */
const [from, to] = (Deno.env.get('ARTWORK_SEEDS') ?? '1-4').split('-').map(
  Number,
);

for (let seed = from; seed <= to; seed++) {
  Deno.test(`artwork inventory: a random series of changes, scans, kills and older releases leaves nothing missing which looking everywhere finds (seed ${seed})`, async () => {
    const f = await artworkLibrary();
    const random = randomFrom(seed);
    const pick = <T>(values: readonly T[]): T =>
      values[Math.floor(random() * values.length)];
    const log: string[] = [];
    const time = queueClock();
    /** What happens while pictures are looked at, until the series ends. */
    let meanwhile = true;
    const during = async <T>(
      chance: number,
      work: () => Promise<T>,
      ref?: ArtworkRef,
    ) => {
      if (!meanwhile || random() >= chance) return await work();
      const name = ref && random() < 0.4
        ? 'its own cover is replaced'
        : pick(Object.keys(interruptions));
      log.push(`(${name})`);
      const undo = await interruptions[name](ref).catch(denied);
      try {
        return await work();
      } finally {
        if (typeof undo === 'function') await undo();
      }
    };
    const start = () =>
      f.start({
        clock: time.clock,
        artwork: {
          ...f.artwork,
          describePage: (...args) =>
            during(0.3, () => f.artwork.describePage(...args)),
          pixels: (ref, options) =>
            during(0.3, () => f.artwork.pixels(ref, options), ref),
        },
      });
    /** A file which cannot be read cannot be written either. */
    const denied = (error: unknown) => {
      if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
    };
    const more = `${f.dir}/more`;
    await Deno.mkdir(more);
    const [files, others] = [f.root, more].map((root) =>
      fileChanges(root, random)
    );
    let pictures = 0;
    const real = () => picture(++pictures);
    /** Folders whose name says where they were. */
    const away = (root: string) => `${root}-away`;
    async function back() {
      for (const root of [f.root, more]) {
        if (await exists(away(root))) await Deno.rename(away(root), root);
      }
    }
    async function songFile(): Promise<string | undefined> {
      const songs = await f.store.catalog.scanFilesSnapshot();
      const paths = songs.map((song) => song.path).sort();
      const path = paths.length ? pick(paths) : undefined;
      return path && await exists(path) ? path : undefined;
    }
    async function outOfReach(path: string | undefined, mode = 0) {
      if (path && await exists(path)) await Deno.chmod(path, mode);
    }
    // By what is there, since a folder may have been moved meanwhile.
    const readable = () => bringBack(f.dir);
    /** Writes of picture facts and previews fail until there is room again. */
    let full = false;
    function withDisk() {
      const { artwork } = f.store;
      const { putAll, savePreviews } = artwork;
      const written = (write: () => Promise<void>) =>
        full ? Promise.reject(new Error('full')) : write();
      artwork.putAll = (sources) => written(() => putAll(sources));
      artwork.savePreviews = (previews) =>
        written(() => savePreviews(previews));
    }
    withDisk();
    async function proposal(entityType: 'album' | 'artist', entityId: string) {
      const known = await f.store.candidates.candidatesFor(
        entityType,
        entityId,
      );
      if (known.length && random() < 0.7) {
        await f.store.candidates.setState(
          pick(known).id,
          pick([
            'open',
            'rejected',
            entityType === 'artist' ? 'accepted' : 'open',
          ]),
        );
      } else {
        const album = entityType === 'album';
        const image = await writeCandidateImage(
          { path: album ? f.root : f.dir },
          random() < 0.5 ? real() : picture(pictures),
          'png',
        );
        await f.store.candidates.addCandidates([{
          entityType,
          entityId,
          kind: 'cover',
          source: 'fixture',
          confidence: 'strong',
          imageHash: image!.hash,
          imageExt: image!.ext,
          libraryId: album ? f.libraryId : null,
          origin: 'https://fixture.test/photo',
        }]);
      }
      f.notify.emit(['proposals'], undefined, 'admins');
    }
    const stationFiles = async () =>
      (await Array.fromAsync(Deno.readDir(`${f.dir}/radio-images`)).catch(
        () => [],
      )).map((file) => `${f.dir}/radio-images/${file.name}`).sort();
    const change = (changes: Record<string, () => Promise<unknown>>) =>
      pick(Object.values(changes))();
    /** Nobody writes into a library which is away. */
    const writes: Record<string, () => Promise<unknown>> = {
      'change a file': () => change(files.changes),
      'change another file': () => change(files.changes),
      'write songs': async () => {
        for (let n = 0; n < 3; n++) await files.changes['write a song']();
      },
      'change the other library': () => change(others.changes),
      async 'a song with a picture'() {
        const path = `Ann/First/${pick([1, 2, 3])}.mp3`;
        await f.song(path, real());
      },
      async 'a cover'() {
        const folder = `${f.root}/${files.folder()}`;
        if (!await exists(folder)) return;
        await Deno.writeFile(
          `${folder}/${pick(['cover', 'artist'])}.png`,
          real(),
        );
      },
      async 'two covers alike'() {
        const image = real();
        for (const folder of [files.folder(), files.folder()]) {
          const path = `${f.root}/${folder}`;
          if (await exists(path)) {
            await Deno.writeFile(`${path}/cover.png`, image);
          }
        }
      },
      async 'a proposed picture cannot be read'() {
        const proposals = await rawSql(f.store).all<
          { type: string; hash: string; ext: string }
        >(`SELECT DISTINCT entity_type AS type, image_hash AS hash,
          image_ext AS ext FROM candidates ORDER BY ALL`);
        if (!proposals.length) return;
        const { type, hash, ext } = pick(proposals);
        const path = type === 'album' ? f.root : f.dir;
        await outOfReach(candidateImagePath({ path }, hash, ext));
      },
      async 'a library goes away'() {
        await Deno.rename(f.root, away(f.root));
      },
      async 'a file cannot be read'() {
        await outOfReach(await songFile());
      },
      async 'a folder cannot be listed'() {
        // What is in it can still be opened by its name.
        await outOfReach(`${f.root}/${files.folder()}`, 0o300);
      },
      async 'an album cover is proposed or not'() {
        const songs = await f.store.catalog.scanFilesSnapshot();
        const albums = [
          ...new Set(songs.flatMap((song) => song.albumId ?? [])),
        ];
        if (albums.length) await proposal('album', pick(albums.sort()));
      },
    };
    /** They come after a scan and before a look, and between the description of
     * a picture and its pixels. They may return what ends them. */
    const interruptions: Record<
      string,
      (ref?: ArtworkRef) => Promise<unknown>
    > = {
      async 'a cover is replaced'() {
        if (await exists(f.root)) await writes['a cover']();
      },
      async 'its own cover is replaced'(ref) {
        const song = (await f.store.catalog.scanFilesSnapshot()).find((song) =>
          ref?.kind === 'album' && song.albumId === ref.id
        );
        if (!song || !await exists(song.path)) return;
        await Deno.writeFile(`${dirname(song.path)}/cover.png`, real());
      },
      async 'a file cannot be read'() {
        if (await exists(f.root)) await outOfReach(await songFile());
      },
      'a file can be read': readable,
      async 'a folder cannot be listed'() {
        if (await exists(f.root)) await writes['a folder cannot be listed']();
      },
      async 'a proposed picture cannot be read'() {
        await writes['a proposed picture cannot be read']();
      },
      async 'a limit for a moment'() {
        await f.state.set('artwork.maxSourceMegabytes', '0');
        return () => f.state.set('artwork.maxSourceMegabytes', '20');
      },
      'no room': () => Promise.resolve(full = true),
      room: () => Promise.resolve(full = false),
    };
    const actions: Record<string, () => Promise<unknown>> = {
      ...writes,
      async 'other library on or off'() {
        const libraries = createLibraries(f.store);
        const known = (await f.store.catalog.listLibraries()).find((l) =>
          l.path === more
        );
        await (known
          ? libraries.remove(known.id)
          : libraries.add('More', more));
      },
      'it is back': back,
      async 'the lookups come across the pictures there are'() {
        const paths = [];
        for (const artist of ['Ann', 'Bob', 'Cat']) {
          for (const folder of ['', 'First/', 'Second/']) {
            for (const name of ['cover', 'artist']) {
              const path = `${f.root}/${artist}/${folder}${name}.png`;
              if (await exists(path)) paths.push(path);
            }
          }
        }
        await f.store.catalog.rememberPictures(
          await Promise.all(paths.map(async (path) => ({
            path,
            signature: await pictureSignature(path),
          }))),
        );
      },
      'files can be read': readable,
      async 'a playlist'() {
        const songs = (await f.songIds()).filter(() => random() < 0.5);
        await f.playlists.create('admin', 'List', songs);
      },
      async 'a photo is accepted or not'() {
        const ids = await f.store.catalog.artistIds();
        if (!ids.length) return;
        await proposal('artist', pick(ids.sort()));
      },
      async 'a station'() {
        const stations = await f.radio.list();
        if (stations.length < 2) {
          await f.radio.create({
            name: `Station ${stations.length}`,
            streamUrl: `http://fixture.test/${stations.length}`,
            homePageUrl: null,
          });
        } else await f.radio.putArtwork(pick(stations).id, real());
      },
      async 'the cover of a station cannot be read'() {
        const paths = await stationFiles();
        if (paths.length) await outOfReach(pick(paths));
      },
      'no room on the disk': () => Promise.resolve(full = true),
      'room on the disk': () => Promise.resolve(full = false),
      async 'a limit for a moment'() {
        await f.state.set('artwork.maxSourceMegabytes', '0');
        if (random() < 0.5) await f.idle();
        await f.state.set('artwork.maxSourceMegabytes', '20');
      },
      'another limit': () =>
        f.state.set('artwork.maxPixels', pick(['1', '64000000'])),
      'a day later': () => Promise.resolve(time.advance(86400000)),
      quick: () => f.scanned(),
      'quick again': () => f.scanned(),
      full: () => f.scanned('full'),
      'an older release scans': () => f.scanWithRelease(),
      'a restart': start,
      async 'a restart with the database'() {
        await f.reopen();
        withDisk();
        await start();
      },
      async 'a kill'() {
        let left = Math.floor(random() * 60);
        await f.killed(
          (sql) => /^\s*(INSERT|UPDATE|DELETE|COMMIT)/.test(sql) && !left--,
          () => f.scanned(),
        );
        await start();
      },
    };
    const healing = new Set([
      'another limit',
      'a limit for a moment',
      'an older release scans',
    ]);
    /** Whatever is missing now, once everything can be read, is on the list,
     * itself or another item with the same picture. */
    async function nothingForgotten() {
      // First with whatever is wrong now, then without.
      if (await exists(f.root)) await f.scanned();
      const before = [meanwhile, full];
      meanwhile = full = false;
      await f.idle();
      await readable();
      if (await exists(f.root)) {
        await f.scanned();
        const listed = await f.listed();
        const missing = (await missingArtwork(f.store, f.artwork)).filter(
          (item) => !item.startsWith('read '),
        );
        const waiting = new Set<string>();
        const forgotten = new Map<string, string>();
        for (const item of missing) {
          const [kind, id] = item.split(' ');
          const shown = await f.artwork.describe(
            { kind: kind as 'song', id },
            { username: 'admin' },
          );
          const hash = shown.kind === 'image'
            ? shown.descriptor.sourceHash
            : shown.kind;
          if (listed.has(item)) waiting.add(hash);
          else forgotten.set(item, hash);
        }
        assertEquals(
          [...forgotten].filter(([, hash]) => !waiting.has(hash)),
          [],
          `forgotten, seed ${seed}: ${log.join(', ')}`,
        );
      }
      [meanwhile, full] = before;
    }
    try {
      await start();
      for (let step = 0; step < 60; step++) {
        const name = pick(Object.keys(actions));
        if (name in writes && !await exists(f.root)) continue;
        // They list everything, and hide what was forgotten before.
        if (healing.has(name) && random() < 0.8) continue;
        log.push(name);
        try {
          if (random() < 0.5 && await exists(f.root)) {
            await writes[pick(['a cover', 'two covers alike'])]();
          }
          await actions[name]();
        } catch (error) {
          denied(error);
        }
        // Sometimes the next step comes while it is still looking.
        if (random() < 0.7) await f.idle();
        if (step % 5 === 4) await nothingForgotten();
      }
      meanwhile = false;
      await f.idle();
      if (await f.state.getTyped('artwork.maxSourceMegabytes') !== 20) {
        await f.state.set('artwork.maxSourceMegabytes', '20');
      }
      await back();
      await readable();
      full = false;
      await f.scanned();
      time.advance(86400000);
      await f.idle();
      assertEquals(
        await missingArtwork(f.store, f.artwork),
        [],
        `seed ${seed}: ${log.join(', ')}`,
      );
      await f.scan();
      const asked = await f.statements(f.look);
      assert(asked.length <= 5, `${asked.length} statements for no change`);
    } finally {
      await readable();
      await f.close();
    }
  });
}
