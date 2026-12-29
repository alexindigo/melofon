import { assertEquals } from '@std/assert';
import { Buffer } from 'node:buffer';
import { createDecisions } from '../src/decisions.ts';
import { imageHash, writeCandidateImage } from '../src/images.ts';
import { createLibraries } from '../src/libraries.ts';
import { createProposalCheck } from '../src/proposal-check.ts';
import { createSaveCheck } from '../src/save-check.ts';
import { scanLibrary } from '../src/scan.ts';
import { writeTags } from '../src/tags.ts';
import { apiFixture, error } from './helpers/api.ts';
import { eventually } from './helpers/lookup.ts';
import {
  damagedApeTag,
  id3Tag,
  id3Text,
  mpegAudio,
} from './helpers/old-tags.ts';

const base = '/api/v1/admin/proposals';
const PNG = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
));
const OWN = new Uint8Array(Buffer.concat([PNG, Buffer.from('own')]));

/** An album of three songs; those in `ape` can't be changed. */
async function fixture(ape: number[], onTrial?: () => Promise<void>) {
  let trials = 0;
  let asks = 0;
  let check!: ReturnType<typeof createProposalCheck>;
  const news: string[] = [];
  const f = await apiFixture({
    services({ store, notify, dir }) {
      const saveCheck = createSaveCheck({
        store,
        dataDir: `${dir}/check`,
        async writeTags(...args) {
          trials++;
          await onTrial?.();
          args[2]?.throwIfAborted();
          await writeTags(...args);
        },
      });
      check = createProposalCheck({
        store,
        saveCheck: {
          ask(...args) {
            asks++;
            return saveCheck.ask(...args);
          },
        },
        notify,
      });
      notify!.subscribe((_types, keys) => news.push(...keys?.proposals ?? []));
      return Promise.resolve({
        decisions: createDecisions(store, { notify, check }),
      });
    },
  });
  await Deno.mkdir(`${f.dir}/check`);
  const root = `${f.dir}/music`;
  await Deno.mkdir(`${root}/Album`, { recursive: true });
  const audio = await mpegAudio();
  const path = (n: number) => `${root}/Album/${n}.mp3`;
  for (const n of [1, 2, 3]) {
    await Deno.writeFile(
      path(n),
      Buffer.concat([
        id3Tag(4, [
          ['TIT2', id3Text(`Song ${n}`)],
          ['TPE1', id3Text('Band')],
          ['TALB', id3Text('Album')],
          [
            'APIC',
            Buffer.concat([Buffer.from('\0image/png\0\x03\0', 'latin1'), OWN]),
          ],
        ]),
        audio.subarray(0, 8000 + n * 100),
        ...(ape.includes(n) ? [damagedApeTag()] : []),
      ]),
    );
  }
  const library = await createLibraries(f.store).add('Music', root);
  await scanLibrary(f.store);
  const songs = await f.store.catalog.scanFilesSnapshot();
  const { credential } = await f.login('bearer');
  const offer = async (picture: Uint8Array) => {
    const image = (await writeCandidateImage(library, picture, 'png'))!;
    const [{ id }] = await f.store.candidates.addCandidates([{
      entityType: 'album',
      entityId: songs[0].albumId!,
      kind: 'cover',
      source: 'fixture',
      confidence: 'strong',
      imageHash: image.hash,
      imageExt: image.ext,
      libraryId: library.id,
      origin: 'https://covers.example.invalid/1',
    }]);
    return id;
  };
  return {
    f,
    path,
    offer,
    news,
    check,
    trials: () => trials,
    asks: () => asks,
    song: (n: number) => songs.find((song) => song.path === path(n))!.id,
    async offerLyrics(n: number) {
      const entry = {
        language: 'eng',
        kind: 'main',
        synced: false,
        lines: [{ text: 'Words' }],
      };
      const [{ id }] = await f.store.candidates.addCandidates([{
        entityType: 'song',
        entityId: songs.find((song) => song.path === path(n))!.id,
        kind: 'lyrics',
        source: 'fixture',
        confidence: 'strong',
        imageHash: await imageHash(Buffer.from('Words')),
        imageExt: 'lyrics',
        libraryId: library.id,
        origin: 'https://lyrics.example.invalid/1',
        details: { lyrics: { origin: 'online', entry } },
      }]);
      return id;
    },
    async view(id: string) {
      const response = await f.get(`${base}/${id}`, credential);
      assertEquals(response.status, 200, await response.clone().text());
      return (await response.json()).proposal;
    },
    accept: (id: string) =>
      f.json(`${base}/${id}/accept`, 'POST', {}, credential),
    async close() {
      await check.close();
      await f.close();
    },
  };
}

const why = {
  code: 'ape_tag',
  message: 'Its APE tag is damaged, or of a kind that cannot be saved.',
};

Deno.test('proposal check: a cover names the songs it cannot reach before anyone accepts, and says so once', async () => {
  const s = await fixture([2]);
  try {
    const files = [1, 2, 3].map(s.path);
    const before = await Promise.all(files.map((path) => Deno.readFile(path)));
    const id = await s.offer(PNG);
    // The first answer doesn't wait for the check.
    assertEquals((await s.view(id)).forecast, null);
    await eventually(() => s.news.length >= 1);
    assertEquals(s.news, [id]);
    const { forecast, files: saved } = await s.view(id);
    assertEquals(forecast, {
      songCount: 3,
      refused: [{ songId: s.song(2), title: 'Song 2', ...why }],
    });
    assertEquals(saved, null);
    // Reading it again, as the event makes the browser do, is no news. The
    // other proposal is looked at after it, so its news comes last.
    const other = await s.offer(OWN.slice(0, -1));
    await s.view(other);
    await eventually(() => s.news.includes(other));
    assertEquals(s.news, [id, other]);
    assertEquals(s.trials(), 1);
    assertEquals(
      await Promise.all(files.map((path) => Deno.readFile(path))),
      before,
    );
  } finally {
    await s.close();
  }
});

Deno.test('proposal check: a song that already has the picture is not missing it', async () => {
  const s = await fixture([1, 2, 3]);
  try {
    const own = await s.offer(OWN);
    const other = await s.offer(PNG);
    await s.view(own);
    await s.view(other);
    await eventually(() => s.news.length >= 1);
    assertEquals(s.news, [other]);
    assertEquals((await s.view(own)).forecast, null);
    assertEquals((await s.view(other)).forecast.refused.length, 3);
  } finally {
    await s.close();
  }
});

Deno.test('proposal check: lyrics that the file cannot take stay in the list, but cannot be accepted', async () => {
  const s = await fixture([2]);
  try {
    const id = await s.offerLyrics(2);
    const fine = await s.offerLyrics(1);
    assertEquals((await s.view(id)).refusal, null);
    await s.view(fine);
    await eventually(() => s.news.length >= 1);
    assertEquals(s.news, [id]);
    assertEquals((await s.view(id)).refusal, why);
    assertEquals((await s.view(fine)).refusal, null);
    const open = await s.f.store.candidates.page({
      offset: 0,
      limit: 9,
      kind: 'lyrics',
      state: 'open',
    });
    assertEquals(open.total, 2);
    await error(await s.accept(id), 409, 'file_refused');
  } finally {
    await s.close();
  }
});

Deno.test('proposal check: a stop ends the trial, says nothing and remembers nothing', async () => {
  const entered = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  const s = await fixture([1, 2, 3], () => {
    entered.resolve();
    return go.promise;
  });
  try {
    const id = await s.offer(PNG);
    await s.view(id);
    await s.view(id); // One check at a time for one proposal.
    await entered.promise;
    assertEquals(s.asks(), 1);
    const closed = s.check.close();
    go.resolve();
    await closed;
    assertEquals([s.trials(), s.news], [1, []]);
    assertEquals((await s.view(id)).forecast, null);
    assertEquals(s.trials(), 1);
  } finally {
    go.resolve();
    await s.close();
  }
});
