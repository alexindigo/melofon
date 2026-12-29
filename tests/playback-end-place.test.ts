// A place with nothing left to play is the end of the entry, heard at a
// simulated speaker. A damaged file at the same place stays a failure.
import { assert, assertEquals } from '@std/assert';
import { Buffer } from 'node:buffer';
import { exact, until, wave } from './helpers/concurrent-playback.ts';
import { episodeFixture } from './helpers/episode-playback.ts';
import { pcmOrigin } from '../src/pcm-origin.ts';

const SECONDS = 10;
const END = SECONDS * 1000;
/** Inside the third-last FLAC packet, where FFmpeg's own seek gives up. */
const LAST_PACKETS = 9770;

type Fixture = Awaited<ReturnType<typeof episodeFixture>>;

function test(name: string, fn: (t: Fixture) => Promise<void>) {
  Deno.test({
    name: `end place: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    async fn() {
      const t = await episodeFixture([22050 + 353, 4410], [44100 * SECONDS]);
      try {
        await fn(t);
      } finally {
        await t.close();
      }
    },
  });
}
const pcm = (wav: Uint8Array, startMs = 0) =>
  wav.subarray(44 + Number(pcmOrigin({ startMs })) * 4);
/** The one silent frame that carries an empty rest through the speaker. */
const nothingLeft = new Uint8Array(4);
const joined = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));

async function flac(wav: Uint8Array) {
  const dir = await Deno.makeTempDir({ prefix: 'end-place-' });
  try {
    await Deno.writeFile(`${dir}/in.wav`, wav);
    const { success, stderr } = await new Deno.Command('ffmpeg', {
      args: ['-v', 'error', '-i', `${dir}/in.wav`, `${dir}/out.flac`],
    }).output();
    assert(success, new TextDecoder().decode(stderr));
    return await Deno.readFile(`${dir}/out.flac`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
/** Give the episode a new downloaded copy and return its decoded sound. */
async function asFlac(t: Fixture, damage?: (bytes: Uint8Array) => void) {
  const sound = wave(44100 * SECONDS, 9000);
  const bytes = await flac(sound);
  damage?.(bytes);
  t.audio[0] = bytes as typeof t.audio[number];
  await t.download(t.episodes[0].id);
  await t.podcasts.idle();
  return sound;
}
const seek = (t: Fixture, positionMs: number) =>
  t.f.server.call('/players/1/seek', 'POST', { positionMs });
const patch = (t: Fixture, options: Record<string, unknown>) =>
  t.f.server.call('/players/1', 'PATCH', options);

test('the last FLAC packets of an episode are heard, then the next entry', async (t) => {
  const sound = await asFlac(t);
  await t.add([t.episodes[0], t.songs[0]]);
  await seek(t, LAST_PACKETS);
  await t.stopped();
  exact(t.played(), joined(pcm(sound, LAST_PACKETS), pcm(t.f.waves[0])));
});

test('an episode at its exact end is played and the next entry follows', async (t) => {
  await t.add([t.episodes[0], t.songs[0]]);
  await seek(t, END);
  await t.stopped();
  exact(t.played(), joined(nothingLeft, pcm(t.f.waves[0])));
  await t.f.server.f.podcastProgress.drain();
  const { episode } = await t.f.server.call(
    `/podcast-episodes/${t.episodes[0].id}`,
  );
  assertEquals(episode.progress.isPlayed, true);
});

test('Play leaves an exact end that was saved before a restart', async (t) => {
  await t.add([t.episodes[0], t.songs[0]]);
  await t.f.persistence.drain();
  await t.f.restart(async (store) => {
    const saved = await store.playback.loadPlayerState(1);
    assert(saved);
    await store.playback.saveState(1, {
      ...saved,
      state: 'pause',
      currentIndex: 0,
      positionMs: END,
    });
  });
  const { player } = await t.f.server.call('/players/1');
  assertEquals([player.state, player.positionMs], ['paused', END]);
  await t.f.server.call('/players/1/play', 'POST', {});
  await t.stopped();
  exact(t.played(), joined(nothingLeft, pcm(t.f.waves[0])));
});

test('a song at its exact end is consumed and the queue stops', async (t) => {
  await patch(t, { isConsumeEnabled: true });
  await t.add([t.songs[0]]);
  await seek(t, 508);
  await t.stopped();
  assertEquals(t.f.players.get(1).queueView().items, []);
});

test('repeat starts a song again from its exact end', async (t) => {
  await patch(t, { repeat: 'single' });
  await t.add([t.songs[0], t.songs[1]]);
  const [entry] = t.f.players.get(1).queueView().items;
  await seek(t, 508);
  await until(() => {
    const { state, current, itemProgressMs } = t.state();
    return state === 'play' && current?.id === entry.id &&
      itemProgressMs > 100 && itemProgressMs < 400;
  });
});

for (const place of [6000, LAST_PACKETS, END]) {
  test(`a damaged file at ${place} ms pauses there and skips nothing`, async (t) => {
    await asFlac(t, (bytes) => {
      for (let i = bytes.length >> 1; i < bytes.length; i++) {
        bytes[i] = i * 31 % 251;
      }
    });
    await t.add([t.episodes[0], t.songs[0]]);
    const [entry] = t.f.players.get(1).queueView().items;
    await seek(t, place);
    await until(() => t.state().state === 'pause');
    assertEquals(t.state().current?.id, entry.id);
    assertEquals(t.state().itemProgressMs, place);
  });
}

test('a missing file at its end pauses there and skips nothing', async (t) => {
  await t.add([t.songs[0], t.songs[1]]);
  await Deno.remove(t.f.paths[0]);
  const [entry] = t.f.players.get(1).queueView().items;
  await seek(t, 508);
  await until(() => t.state().state === 'pause');
  assertEquals(t.state().current?.id, entry.id);
});
