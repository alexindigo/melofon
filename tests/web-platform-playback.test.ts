import { assertEquals } from '@std/assert';
import type { AudioPort } from '../web/src/protocol/local-playback.ts';
import type { PlaybackDetails } from '../web/src/protocol/playback.ts';
import type { Artwork } from '../web/src/protocol/types.ts';

// These adapters are type-checked by the WebUI's DOM-enabled project. Keep
// lib.dom out of the server test program, which uses Deno's WebSocket types.
async function loadAdapter<T>(file: string): Promise<T> {
  return await import(
    new URL(`../web/src/platform/${file}.ts`, import.meta.url).href
  );
}

Deno.test('Web audio restores user volume when disabling fallback ReplayGain', async () => {
  const element = { volume: 1, addEventListener() {} };
  const document = {
    createElement: () => element,
    body: { append() {} },
  };
  const { createAudio } = await loadAdapter<{
    createAudio(document: unknown): AudioPort;
  }>('audio');
  const audio = createAudio(document);
  audio.volume(80);
  audio.gain(0.5);
  assertEquals(element.volume, 0.4);
  audio.prepareGain(false);
  assertEquals(element.volume, 0.8);
});

Deno.test('Web media session replaces same-track placeholder metadata', async () => {
  type Metadata = { title: string; artist: string; artwork: { src: string }[] };
  const actions = new Map<string, unknown>();
  let position: unknown;
  const seeks: number[] = [];
  const session = {
    setActionHandler(action: string, handler: unknown) {
      actions.set(action, handler);
    },
    playbackState: 'none',
    metadata: null as Metadata | null,
    setPositionState(value: unknown) {
      position = value;
    },
  };
  const { createMediaSession } = await loadAdapter<{
    createMediaSession(session: unknown, ports: unknown): (
      player: PlaybackDetails | null,
      art: Artwork | null,
    ) => void;
  }>('media-session');
  const original = Object.getOwnPropertyDescriptor(globalThis, 'MediaMetadata');
  let updates = 0;
  Object.defineProperty(globalThis, 'MediaMetadata', {
    configurable: true,
    value: class {
      constructor(data: Metadata) {
        updates++;
        Object.assign(this, data);
      }
    },
  });
  using _restore = {
    [Symbol.dispose]() {
      if (original) {
        Object.defineProperty(globalThis, 'MediaMetadata', original);
      } else Reflect.deleteProperty(globalThis, 'MediaMetadata');
    },
  };
  const sync = createMediaSession(session, {
    command() {},
    seek(value: number) {
      seeks.push(value);
    },
    position: () => 12000,
  });
  const placeholder = { id: 'song', label: 'Loading track' };
  const player = (song: typeof placeholder, state: 'playing' | 'paused') =>
    ({ state, current: { kind: 'song', song } }) as PlaybackDetails;
  sync(player(placeholder, 'paused'), null);
  assertEquals(session.metadata?.title, 'Loading track');
  const resolved = { ...placeholder, label: 'Afterimage' };
  sync(player(resolved, 'playing'), null);
  assertEquals(session.metadata?.title, 'Afterimage');
  const art = {
    url: 'http://melofon.home/cover',
    version: 'cover',
    width: 128,
    height: 128,
    dominantColor: null,
    thumbHash: null,
  };
  sync(player(resolved, 'playing'), art);
  assertEquals(session.metadata?.artwork, [{ src: art.url }]);
  sync(player(resolved, 'paused'), art);
  assertEquals(session.playbackState, 'paused');
  assertEquals(updates, 3);
  const live = {
    ...player(resolved, 'playing'),
    current: { kind: 'station', media: { title: 'Night Signal' } },
  } as PlaybackDetails;
  sync(live, null);
  assertEquals(session.metadata?.title, 'Night Signal');
  const enabled = () =>
    [...actions].filter(([, handler]) => !!handler)
      .map(([action]) => action);
  assertEquals(enabled(), ['play', 'pause']);
  sync({ ...live, state: 'paused' }, null);
  assertEquals(session.playbackState, 'paused');
  sync(player(resolved, 'paused'), art);
  assertEquals(enabled().length, 7);
  const episode = {
    ...player(resolved, 'playing'),
    durationMs: 90000,
    current: {
      kind: 'episode',
      episode: { id: 'one', title: 'Pilot', podcastTitle: 'Signal Path' },
    },
  } as PlaybackDetails;
  sync(episode, art);
  assertEquals(session.metadata?.title, 'Pilot');
  assertEquals(session.metadata?.artist, 'Signal Path');
  assertEquals(session.metadata?.artwork, [{ src: art.url }]);
  assertEquals(position, { duration: 90, position: 12, playbackRate: 1 });
  assertEquals(enabled(), [
    'play',
    'pause',
    'seekto',
    'seekbackward',
    'seekforward',
  ]);
  (actions.get('seekto') as (event: unknown) => void)({ seekTime: 33 });
  (actions.get('seekbackward') as (event: unknown) => void)({ seekOffset: 5 });
  (actions.get('seekforward') as (event: unknown) => void)({});
  assertEquals(seeks, [33000, 7000, 22000]);
  sync(live, null);
  assertEquals(enabled(), ['play', 'pause']);
  sync(null, null);
  assertEquals(session.metadata, null);
  assertEquals(enabled(), []);
});
