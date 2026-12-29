import { assert, assertEquals } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import { pictureSignature, writeCandidateImage } from '../src/images.ts';
import { artworkLibrary, picture } from './helpers/artwork-library.ts';
import { queueClock } from './helpers/queue-clock.ts';
import { exists, fileChanges, randomFrom } from './helpers/random-library.ts';
import { missingArtwork } from './helpers/whole-library-artwork.ts';

for (const seed of [1, 2, 3]) {
  Deno.test(`artwork inventory: a random series of changes, scans, kills and older releases leaves nothing missing which looking everywhere finds (seed ${seed})`, async () => {
    const f = await artworkLibrary();
    const random = randomFrom(seed);
    const pick = <T>(values: readonly T[]): T =>
      values[Math.floor(random() * values.length)];
    const log: string[] = [];
    const time = queueClock();
    const start = () => f.start({ clock: time.clock });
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
    const unreadable = new Set<string>();
    async function readable() {
      for (const path of unreadable) {
        await Deno.chmod(path, 0o644).catch(() => {});
      }
      unreadable.clear();
    }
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
      async 'a library goes away'() {
        await Deno.rename(f.root, away(f.root));
      },
      async 'a file cannot be read'() {
        const path = await songFile();
        if (!path) return;
        await Deno.chmod(path, 0);
        unreadable.add(path);
      },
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
        const entityId = pick(ids);
        const [known] = await f.store.candidates.candidatesFor(
          'artist',
          entityId,
        );
        if (known) {
          await f.store.candidates.setState(
            known.id,
            pick(['open', 'accepted', 'rejected']),
          );
        } else {
          const image = await writeCandidateImage(
            { path: f.dir },
            random() < 0.5 ? real() : picture(5000),
            'png',
          );
          await f.store.candidates.addCandidates([{
            entityType: 'artist',
            entityId,
            kind: 'cover',
            source: 'fixture',
            confidence: 'strong',
            imageHash: image!.hash,
            imageExt: image!.ext,
            libraryId: null,
            origin: 'https://fixture.test/photo',
          }]);
        }
        f.notify.emit(['proposals'], undefined, 'admins');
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
    try {
      await start();
      for (let step = 0; step < 60; step++) {
        const name = pick(Object.keys(actions));
        if (name in writes && !await exists(f.root)) continue;
        log.push(name);
        try {
          await actions[name]();
        } catch (error) {
          // A file which cannot be read cannot be written either.
          if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
        }
        // Sometimes the next step comes while it is still looking.
        if (random() < 0.7) await f.idle();
      }
      await back();
      await readable();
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
