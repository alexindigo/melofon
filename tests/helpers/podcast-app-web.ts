import { assert } from '@std/assert';
import { createApiClient } from '../../web/src/client/api.ts';
import {
  createEventBus,
  type EventSocket,
} from '../../web/src/client/events.ts';
import { createPodcasts } from '../../web/src/client/podcasts.ts';
import { createEpisodeProgress } from '../../web/src/client/episode-progress.ts';
import { createEpisodeActions } from '../../web/src/client/episode-actions.ts';
import { createLocalPlayer } from '../../web/src/client/local-player.ts';
import { createSavedQueue } from '../../web/src/client/saved-queue.ts';
import { createPlaybackReporter } from '../../web/src/client/playback-reporter.ts';
import type { Me, Server } from '../../web/src/protocol/types.ts';
import { playbackChannels } from './local-playback.ts';
import { until } from './concurrent-playback.ts';
import type { podcastAppsFixture } from './podcast-apps.ts';

/** Real web client + real HTTP/WS, with only the browser audio device simulated. */
export async function podcastAppWeb(
  t: Awaited<ReturnType<typeof podcastAppsFixture>>,
) {
  const credential = t.credentials.bob;
  const api = createApiClient({
    baseUri: `${t.f.origin}/`,
    fetch(url, init) {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${credential}`);
      headers.set('Origin', t.f.origin);
      return t.f.request(new URL(url).pathname + new URL(url).search, {
        ...init,
        headers,
      });
    },
    onUnauthorized() {
      throw new Error('Unexpected web sign-out');
    },
  });
  const clock = {
    now: Date.now,
    after(ms: number, callback: () => void) {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
  };
  const sockets: WebSocket[] = [];
  const events = createEventBus({
    baseUri: `${t.f.origin}/`,
    clock,
    createSocket(url) {
      const socket = new WebSocket(url, {
        headers: { Authorization: `Bearer ${credential}`, Origin: t.f.origin },
      });
      sockets.push(socket);
      return socket as unknown as EventSocket;
    },
    isVisible: () => true,
    onVisibilityChange: () => () => {},
    probeMe: () => Promise.resolve('signed-in'),
    onUnauthorized() {
      throw new Error('Unexpected web event sign-out');
    },
  });
  events.start();
  await until(() => !!events.state.hello);
  const { data: { me } } = await api.request<{ me: Me }>('/me');
  const podcasts = createPodcasts({
    api,
    events,
    account: () => me,
    server: () => ({ api: events.state.hello!.api }) as Server,
  });
  const progress = createEpisodeProgress({
    api,
    clock,
    events,
    enabled: podcasts.canProgress,
    active: () => true,
    clockOffsetMs: () => 0,
    read: podcasts.episode,
    revalidate: podcasts.revalidateEpisode,
    publish: podcasts.publishProgress,
  });
  const saved = createSavedQueue({ api, events });
  let position = 0;
  const loads: number[] = [];
  const errors: unknown[] = [];
  const local = createLocalPlayer({
    api,
    clock,
    saved,
    progress,
    reporter: createPlaybackReporter(api, clock),
    tabId: 'podcast-app-proof',
    channel: playbackChannels(),
    supportsAudio: () => true,
    gainMode: () => 'off',
    random: () => 0,
    capabilitiesReady: async () => {
      await api.request('/me/playback-capabilities', {
        method: 'PUT',
        body: {
          name: 'Proof audio',
          platform: 'Web',
          directPlayProfiles: [{
            containers: [],
            audioCodecs: [],
            protocols: ['http'],
          }],
          transcodingProfiles: [],
        },
      });
    },
    readSong: () => Promise.reject(new Error('Not a song')),
    resolveReferences: () => Promise.resolve([]),
    radioStream: () => Promise.reject(new Error('Not radio')),
    reportError: (error) => errors.push(error),
    audio: {
      position: () => position,
      load(_url, at) {
        position = at;
        loads.push(at);
      },
      seek(at) {
        position = at;
      },
      play: () => Promise.resolve(),
      pause() {},
      clear() {},
      volume() {},
      gain() {},
      prepareGain() {},
      listen: () => () => {},
    },
  });
  local.start(me.id);
  await saved.start();
  const actions = createEpisodeActions({
    available: podcasts.canProgress,
    write: progress.mutate,
    startOver: local.startOverEpisode,
    reportError: (error) => errors.push(error),
  });
  return {
    api,
    events,
    podcasts,
    progress,
    local,
    actions,
    loads,
    errors,
    async pauseAt(at: number) {
      position = at;
      await local.target.command('pause');
    },
    async playFresh(id: string) {
      local.reset();
      local.start(me.id);
      const episode = await podcasts.episode(id, new AbortController().signal);
      await local.playEpisode(episode, {
        id: episode.podcastId,
        title: 'Show',
      });
      assert(!errors.length, String(errors));
      return loads.at(-1);
    },
    async close() {
      local.reset();
      progress.reset();
      saved.dispose();
      podcasts.reset();
      const closed = sockets.filter((socket) =>
        socket.readyState !== WebSocket.CLOSED
      )
        .map((socket) =>
          new Promise<void>((resolve) =>
            socket.addEventListener('close', () => resolve(), { once: true })
          )
        );
      events.stop();
      await Promise.all(closed);
      api.advanceGeneration();
    },
  };
}
