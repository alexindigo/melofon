import { assert, assertEquals } from '@std/assert';
import { decodeBase64 } from '@std/encoding/base64';
import type { Proposal } from '../web/src/protocol/admin.ts';
import { candidateImagePath, writeCandidateImage } from '../src/images.ts';
import { createMedia } from '../src/media.ts';
import type { RelocationStep } from '../src/relocate.ts';
import { FILES_MOVING } from '../src/store/lookups.ts';
import { rawSql } from '../src/store/testing.ts';
import { writeTags } from '../src/tags.ts';
import { otherProgram } from './helpers/other-program.ts';
import { randomFrom } from './helpers/random-library.ts';
import { belongings } from './helpers/relocation-library.ts';
import { proposalsPath, tidyFilesApi } from './helpers/tidy-files-api.ts';

/** More of them: `FILE_NAMES_SEEDS=5-400`. */
const [from, to] = (Deno.env.get('FILE_NAMES_SEEDS') ?? '1-4').split('-').map(
  Number,
);
const media = createMedia();
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const PNG = decodeBase64(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
);
/** Answers that say no and change nothing. */
const refusals = [
  'file_refused',
  'library_unavailable',
  'not_found',
  'proposal_changed',
  'publication_pending',
  'file_exists',
];
const templates = [
  '{albumArtist}/{album} ({year})/{track} {title}',
  '{albumArtist}/{album}/{disc}-{track} {title}',
  '{album}/{title}',
];

for (let seed = from; seed <= to; seed++) {
  Deno.test(`file names: suggestions, answers, uploads, kills and another program lose nothing (seed ${seed})`, async () => {
    const random = randomFrom(seed);
    const log: string[] = [];
    let busy = false, uploading = false, isKilled = false;
    /** Steps of a move fail for a while, wherever it is just then. */
    let isDiskBad = false;
    let killed = Promise.withResolvers<void>();
    let onStep = (_step: RelocationStep) => Promise.resolve();
    /** What the server calls a failure and no bad disk explains. */
    const failures: string[] = [];
    const t = await tidyFilesApi({
      saves: true,
      step: (step) => onStep(step),
      log: {
        event(id, facts) {
          const error = String((facts as { error?: unknown }).error ?? '');
          // Files that are no music have failures of their own.
          const isOurs = ['relocation_failed', 'naming_failed', 'scan_failed']
            .includes(id);
          if (!isOurs || error.includes('EIO')) return;
          log.push(`  ${id}: ${error}`);
          failures.push(`${id}: ${error}`);
        },
      },
    });
    const { store } = t.f;
    const albums = [
      { artist: 'Mira', name: 'Tide', year: '2011' },
      { artist: 'Mira', name: 'Ebb', year: '2013' },
      { artist: 'mira', name: 'tide', year: '2011' },
      { artist: 'Nika Belova', name: 'Caf\u00e9: Live?', year: '1998' },
      { artist: 'Nika Belova', name: 'Cafe\u0301 Live', year: '1998' },
      { artist: 'Elisa Voss', name: 'Wege', year: '' },
    ];
    const folders = [
      'Downloads',
      'Downloads/in',
      'Mira/Tide (2011)',
      'Mira',
      'nika belova',
      'Tide',
      '',
    ];
    const other = otherProgram({
      root: t.root,
      store,
      media,
      random,
      folders,
      names: ['01 Title 1', '02 Title 2', 'cover', 'artist', 'x'],
      suffixes: ['.lrc', '.jpg', '.cue', '.mp3', '.txt'],
    });
    const { pick, place, free, addText } = other;
    onStep = async (step) => {
      if (isDiskBad && random() < 0.95) {
        log.push(`  ${step}: i/o error`);
        throw new Error('EIO: i/o error');
      }
      if (busy && random() < 0.08) {
        log.push(`  ${step}: another program ${await other.act()}`);
      }
      // A request that waits for a killed server would never end here.
      if (busy && !uploading && random() < 0.02) {
        // What is accepted in the last moment waits for the next start.
        for (const last of ['cover', 'tag fix']) {
          if (random() < 0.5) {
            log.push(`  ${last}`);
            await ours[last]();
          }
        }
        log.push(`  ${step}: killed`);
        isKilled = true;
        killed.resolve();
        // Nothing runs after a kill, not even what cleans up.
        await new Promise(() => {});
      }
    };
    const tags = (
      album: typeof albums[number],
      track: number,
      disc: number,
    ): [string, string][] => [
      // Some with a character that a tag fix takes out.
      ['TIT2', `Title ${other.next()}${random() < 0.15 ? '\u200b' : ''}`],
      ['TPE1', album.artist],
      ['TPE2', album.artist],
      ['TALB', album.name],
      ['TRCK', String(track)],
      ['TPOS', String(disc)],
      ...(album.year ? [['TDRC', album.year] as [string, string]] : []),
    ];

    /** Every save is done, is worked on, or waits for a time or a move that is
     * really there. One that nobody would take again never gets fine. */
    async function areSavesFine(): Promise<boolean> {
      const [jobs] = await rawSql(store).all<
        { active: number; waiting: number }
      >(
        `SELECT count(*) FILTER (state = 'active')::INTEGER AS active,
          count(*) FILTER (state = 'waiting' AND
            last_error = '${FILES_MOVING}')::INTEGER AS waiting
        FROM lookup_jobs`,
      );
      return !jobs.active &&
        (!jobs.waiting || (await store.relocations.unfinished()).length > 0);
    }
    /** The moves have ended or can't, and a scan has seen it. A kill in between
     * ends the wait, and everything starts again. */
    async function quiet(): Promise<void> {
      for (;;) {
        let stopped = false;
        const { tidyFiles, scan } = t;
        const work = (async () => {
          while (!stopped) {
            const { total, waitingFor } = await tidyFiles.moves.progress();
            if (!total || waitingFor === 'interrupted') break;
            await pause(5);
          }
          if (stopped) return;
          await scan.run({ mode: 'quick' });
          await tidyFiles.names.refresh();
          while (!stopped && !await areSavesFine()) await pause(20);
        })();
        const end = await Promise.race([
          work.then(() => 'done'),
          killed.promise.then(() => 'killed'),
        ]);
        stopped = true;
        if (end === 'done') return;
        work.catch(() => {});
        killed = Promise.withResolvers();
        isKilled = false;
        await t.restartAfterKill();
      }
    }
    async function answer(path: string, body: unknown = {}) {
      const result = await t.call(path, 'POST', body);
      if (result.status !== 200) {
        assert(refusals.includes(result.code), JSON.stringify(result));
        log.push(`  ${result.code}`);
      }
      return result;
    }
    /** Moves that should have come to an end. One stays open while other files
     * have both the new and the old name of a file. */
    async function left() {
      const open = [];
      for (const id of await store.relocations.unfinished()) {
        const { state, problem } = (await store.relocations.get(id))!;
        const isBlocked = state === 'moving' &&
          ['file_exists', 'file_changed'].includes(problem?.code ?? '');
        if (!isBlocked) open.push({ id, state, problem });
      }
      return open;
    }
    function repairDisk() {
      log.push('good disk');
      isDiskBad = false;
      // Nobody waits here for the next look by itself.
      t.tidyFiles.moves.wake();
    }
    const naming = `/api/v1/admin/libraries/${t.library.id}/naming`;
    const wantedNames = (proposals: Proposal[]) =>
      proposals.map(({ id }) => id).sort();

    async function acceptCover(entityId: string) {
      const [added] = await store.candidates.addCandidates([{
        entityType: 'album',
        entityId,
        kind: 'cover',
        source: 'fixture',
        confidence: 'strong',
        imageHash: image.hash,
        imageExt: image.ext,
        libraryId: t.library.id,
        origin: `https://covers.example.invalid/${other.next()}`,
      }]);
      // Another program may have taken the picture away.
      await writeCandidateImage(t.library, PNG, 'png');
      // An album is offered the same picture only once.
      if (!added) return;
      const result = await t.call(
        `${proposalsPath}/${added.id}/accept`,
        'POST',
      );
      // A scan can have regrouped the album since. That is an internal error
      // for covers, with or without moves.
      assert([200, 409, 500].includes(result.status), JSON.stringify(result));
      log.push(`  ${result.code ?? 'accepted'}`);
    }

    const ours: Record<string, () => Promise<void>> = {
      async accept() {
        const open = wantedNames(await t.proposals());
        if (open.length) await answer(`${proposalsPath}/${pick(open)}/accept`);
      },
      async 'accept all'() {
        const ids = wantedNames(await t.proposals());
        if (!ids.length) return;
        const { results } = await answer(`${proposalsPath}/accept`, { ids });
        assertEquals(results.length, ids.length);
      },
      async undo() {
        const moved = wantedNames(await t.proposals('state=accepted'));
        if (moved.length) {
          await answer(`${proposalsPath}/${pick(moved)}/revert`);
        }
      },
      async 'after all'() {
        const put = wantedNames(await t.proposals('state=rejected'));
        if (put.length) await answer(`${proposalsPath}/${pick(put)}/accept`);
      },
      async dismiss() {
        const open = wantedNames(await t.proposals());
        if (open.length) await answer(`${proposalsPath}/${pick(open)}/reject`);
      },
      async 'bad disk'() {
        isDiskBad = true;
        await ours['cover and names']();
        // The move is stuck by now, and people go on accepting things.
        await quiet();
        for (const name of ['cover', 'tag fix', 'cover']) await ours[name]();
      },
      async stop() {
        const { stoppedCount } = await answer('/api/v1/admin/moves/stop');
        log.push(`  ${stoppedCount} stopped`);
      },
      async template() {
        const changed = await t.call(naming, 'PATCH', {
          template: pick(templates),
        });
        assertEquals(changed.status, 200);
      },
      async upload() {
        const path = place(pick(folders), `upload ${other.next()}.mp3`);
        if (isKilled) await quiet();
        uploading = true;
        const response = await t.f.request(
          `/api/v1/admin/libraries/${t.library.id}/files?path=${
            encodeURIComponent(path)
          }`,
          {
            method: 'PUT',
            headers: { Authorization: `Bearer ${credential}` },
            body: (await other.newSong(
              tags(pick(albums), other.next(), 1),
            )) as Uint8Array<ArrayBuffer>,
          },
        );
        uploading = false;
        const receipt = await response.json();
        if (receipt.code === 'library_unavailable') {
          // The other program took the folder where it was arriving.
          other.doubtNewest();
        } else assertEquals(response.status, 201, JSON.stringify(receipt));
      },
      async 'tag fix'() {
        const { proposals } = await t.call(`${proposalsPath}?kind=fields`);
        const { id, state } = pick(
          (proposals as Proposal[]).sort((a, b) => a.id < b.id ? -1 : 1),
        ) ?? {};
        if (!id || state === 'rejected') return;
        await answer(
          `${proposalsPath}/${id}/${
            state === 'accepted' ? 'revert' : pick(['accept', 'reject'])
          }`,
        );
      },
      async cover() {
        const known = await rawSql(store).all<{ id: string }>(
          'SELECT id FROM albums ORDER BY id',
        );
        if (!known.length) return;
        await acceptCover(pick(known).id);
      },
      /** Its cover waits behind the move of the same album. */
      async 'cover and names'() {
        const open = (await t.proposals()).sort((a, b) => a.id < b.id ? -1 : 1);
        if (!open.length) return;
        const { id, entityId } = pick(open);
        await acceptCover(entityId);
        await answer(`${proposalsPath}/${id}/accept`);
      },
      async save() {
        // Saves take turns with moves.
        await quiet();
        const songs = await rawSql(store).all<{ path: string }>(
          'SELECT path FROM files ORDER BY id',
        );
        const { path } = pick(songs) ?? {};
        if (!path || !await Deno.lstat(path).catch(() => null)) return;
        await writeTags(path, {
          text: { title: [`Saved ${other.next()}`] },
        }).catch(() => {});
      },
      async another() {
        log.push(`  another program ${await other.act()}`);
      },
    };

    const { credential } = await t.f.login('bearer');
    const image = (await writeCandidateImage(t.library, PNG, 'png'))!;
    await other.addPicture(candidateImagePath(t.library, image.hash, 'png'));
    try {
      let track = 0;
      for (const album of albums) {
        const own = `In ${other.next()}`;
        const discs = random() < 0.3 ? 2 : 1;
        for (let n = 0; n < 1 + Math.floor(random() * 3); n++) {
          const disc = 1 + n % discs;
          const folder = random() < 0.25
            ? pick(folders)
            : discs > 1
            ? `${own}/CD${disc}`
            : own;
          const name = place(folder, `s${++track}`);
          await other.addSong(`${name}.mp3`, tags(album, track, disc));
          if (random() < 0.3) await addText(`${name}.lrc`);
          for (const file of ['cover.jpg', 'back.jpg', 'all.cue', 'x.txt']) {
            const path = place(folder, file);
            if (random() < 0.25 && await free(path)) await addText(path);
          }
        }
        if (random() < 0.3) await addText(`${own}/artist.jpg`);
      }
      await t.scan.run({ mode: 'full' });
      const changed = await t.call(naming, 'PATCH', { isEnabled: true });
      assertEquals(changed.status, 200);
      const identities = await other.songKeys();
      const username = (await t.call('/api/v1/me')).me.username;
      const ids = [...identities.keys()].sort();
      for (const id of ids) {
        const { annotations, listens } = store;
        if (random() < 0.5) {
          await annotations.appendStarEvent(username, id, 'song', 'star');
        }
        if (random() < 0.5) await annotations.setRating(username, id, 4);
        if (random() < 0.5) {
          await listens.record(username, id, { source: 'test' });
        }
      }
      await store.playlists.create(username, 'All', ids);
      const own = await belongings(store);
      await quiet();

      busy = true;
      for (let round = 0; round < 12; round++) {
        const name = pick([
          'accept',
          'accept all',
          'accept all',
          'undo',
          'bad disk',
          ...Object.keys(ours),
        ]);
        if (isDiskBad && random() < 0.4) repairDisk();
        log.push(name);
        await ours[name]();
        // Sometimes the next request comes while files move.
        if (random() < 0.7) await quiet();
      }
      busy = false;
      log.push('end');
      repairDisk();
      await quiet();
      await t.endSaves();
      assert(await areSavesFine(), 'a save that nobody would take again');
      for (let n = 0; n < 9; n++) {
        await quiet();
        if (!(await left()).length) break;
        t.tidyFiles.moves.wake();
      }
      assertEquals(await left(), []);
      await quiet();

      await other.check(identities);
      // What people attached to a song is still on the same song.
      const now = await belongings(store);
      const kept = new Set(
        [...identities].filter(([id, key]) => other.isKept(id, key))
          .map(([id]) => id),
      );
      for (const kind of ['stars', 'ratings', 'listens', 'playlist'] as const) {
        const songs = (rows: Record<string, unknown>[]) =>
          rows.map((row) => String(row.target_id ?? row.track_id))
            .filter((id) => kept.has(id)).sort();
        assertEquals(songs(now[kind]), songs(own[kind]), kind);
      }
      // Whatever is offered now can be done: nothing refuses it.
      const open = await t.proposals();
      if (open.length) {
        await answer(`${proposalsPath}/accept`, {
          ids: open.map(({ id }) => id),
        });
        await quiet();
        for (const { id } of open) {
          const { proposal } = await t.call(`${proposalsPath}/${id}`);
          log.push(
            `last: ${proposal.state} ${proposal.publication.error?.message}`,
          );
        }
        await other.check(identities);
      }
      assertEquals(failures, []);
    } catch (error) {
      console.log(`seed ${seed}\n${log.join('\n')}`);
      throw error;
    } finally {
      await t.close();
    }
  });
}
