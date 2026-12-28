import { assert, assertEquals } from '@std/assert';
import type {
  Episode,
  PlayerDetails,
  Podcast,
  QueuePage,
} from '../../web/src/protocol/types.ts';
import { episodeCode } from './fixtures.ts';
import { podcastFacts } from './podcast-checks.ts';
import type { createHouseholdBrowsers } from './browsers.ts';

type Api = <T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: unknown,
) => Promise<T>;
type Browsers = Awaited<ReturnType<typeof createHouseholdBrowsers>>;

export function createHouseholdPodcasts(ports: {
  api: Api;
  world: string;
  channelId: string;
  playerId: string;
  songs: string[];
  wait(ms: number): Promise<void>;
  restart(signal?: 'SIGTERM' | 'SIGKILL'): Promise<void>;
  touch(id: string, intent?: 'play' | 'quiet' | 'unknown'): void;
  browsers(): Browsers;
  write(kind: string, facts: Record<string, unknown>): void;
  qualifyPlace?(): Promise<void>;
}) {
  const { api, playerId, world } = ports;
  const rowPath = (id: string) => `/podcast-episodes/${id}`;

  async function until<T>(
    read: () => Promise<T>,
    accepts: (value: T) => boolean,
    label: string,
  ): Promise<T> {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const value = await read();
      if (accepts(value)) return value;
      await ports.wait(500);
    }
    throw new Error(`Podcast scenario did not reach ${label}`);
  }
  async function episodes() {
    return (await api<{ episodes: Episode[] }>(
      'GET',
      `/podcasts/${ports.channelId}/episodes?limit=200`,
    )).episodes;
  }
  async function episode(id: string) {
    return (await api<{ episode: Episode }>('GET', rowPath(id))).episode;
  }
  async function player() {
    return (await api<{ player: PlayerDetails }>('GET', `/players/${playerId}`))
      .player;
  }
  async function snapshot() {
    const { podcasts } = await api<{ podcasts: Podcast[] }>('GET', '/podcasts');
    const all: Episode[] = [];
    for (const channel of podcasts) {
      all.push(
        ...(await api<{ episodes: Episode[] }>(
          'GET',
          `/podcasts/${channel.id}/episodes?limit=200`,
        )).episodes,
      );
    }
    return podcastFacts(podcasts, all);
  }
  async function download(id: string) {
    await api('POST', `${rowPath(id)}/download`, {});
    const ready = await until(
      () => episode(id),
      (value) => value.status === 'completed' || value.status === 'error',
      'download completion',
    );
    assert(
      ready.streamUrl && ready.status === 'completed',
      `Episode download failed: ${JSON.stringify(ready)}`,
    );
    ports.write('podcast-download-checked', {
      episode: ready,
      player: await player(),
    });
    return ready;
  }
  async function remove(id: string) {
    await api('DELETE', `${rowPath(id)}/download`);
    const deleted = await episode(id);
    assertEquals(deleted.status, 'deleted');
    assertEquals(deleted.streamUrl, null);
    ports.write('podcast-delete-checked', {
      episode: deleted,
      player: await player(),
    });
  }
  async function refresh(publish = false) {
    const { podcast: before } = await api<{ podcast: Podcast }>(
      'GET',
      `/podcasts/${ports.channelId}`,
    );
    if (publish) await (await fetch(`${world}/podcast/publish`)).body?.cancel();
    await api('POST', `/podcasts/${ports.channelId}/refresh`, {});
    await until(
      () => api<{ podcast: Podcast }>('GET', `/podcasts/${ports.channelId}`),
      (value) =>
        value.podcast.status === 'completed' &&
        value.podcast.lastRefreshedAtMs !== before.lastRefreshedAtMs,
      'feed refresh publication',
    );
    const rows = await episodes();
    if (publish) assertEquals(rows.length, 4);
    ports.write('podcast-refresh-checked', {
      episodes: rows,
      player: await player(),
    });
  }
  async function heard(number: number, afterSecond = -1) {
    return await until(
      async () => {
        const current = await player();
        const receivers = await (await fetch(`${world}/speakers`)).json() as {
          heard: { code: number; second: number; atMs: number } | null;
        }[];
        return { current, receivers };
      },
      ({ current, receivers }) =>
        current.current?.kind === 'episode' &&
        current.current.episode.title === `Episode ${number}` &&
        current.state === 'playing' && receivers.some((receiver) =>
          receiver.heard?.code === episodeCode(number) &&
          receiver.heard.second > afterSecond &&
          Date.now() - receiver.heard.atMs < 3000
        ),
      `decoded Episode ${number} on a speaker`,
    );
  }
  async function mix() {
    const rows = (await episodes()).filter((row) => row.streamUrl);
    if (!rows.length) return;
    const chosen = rows[0];
    const references = [
      { kind: 'episode', id: chosen.id },
      { kind: 'song', id: ports.songs[5] },
      { kind: 'song', id: ports.songs[0] },
      { kind: 'episode', id: chosen.id },
    ];
    await api('POST', `/players/${playerId}/queue/items`, {
      references,
      clear: true,
      startPlaying: true,
    });
    ports.touch(playerId, 'play');
    ports.write('podcast-mix-added', { references });
  }
  async function scenario() {
    await api('PATCH', `/players/${playerId}`, {
      repeat: 'all',
      isConsumeEnabled: false,
      isShuffleEnabled: false,
      crossfadeMs: 0,
    });
    await api('POST', `/players/${playerId}/queue/items`, {
      references: [{ kind: 'song', id: ports.songs[5] }],
      clear: true,
      startPlaying: true,
    });
    ports.touch(playerId, 'play');
    const stable = await player();
    // Subscription deletion is separate from removing one downloaded copy.
    const { podcast: temporary } = await api<{ podcast: Podcast }>(
      'POST',
      '/podcasts',
      {
        feedUrl: `${world}/podcast.xml?subscription=temporary`,
      },
    );
    await api('DELETE', `/podcasts/${temporary.id}`);
    assertEquals((await player()).current?.entryId, stable.current?.entryId);
    ports.write('podcast-subscribe-delete-checked', {
      id: temporary.id,
      player: await player(),
    });
    const initial = await until(
      episodes,
      (rows) => rows.length === 2,
      'initial feed',
    );
    assertEquals(initial.length, 2);
    const first = initial.find((row) => row.title === 'Episode 1')!;
    const second = initial.find((row) => row.title === 'Episode 2')!;
    await download(first.id);
    await download(second.id);
    await refresh(true);
    const { items } = await api<QueuePage>(
      'POST',
      `/players/${playerId}/queue/items`,
      {
        references: [
          { kind: 'song', id: ports.songs[5] },
          { kind: 'episode', id: first.id },
          { kind: 'song', id: ports.songs[0] },
          { kind: 'episode', id: second.id },
          { kind: 'episode', id: first.id },
        ],
        clear: true,
        startPlaying: true,
      },
    );
    await api('POST', `/players/${playerId}/play`, {
      entryId: items[1].entryId,
    });
    ports.touch(playerId, 'play');
    ports.write('podcast-speaker-heard', await heard(1));
    await ports.qualifyPlace?.();
    await ports.restart('SIGKILL');
    ports.write('podcast-speaker-after-restart', await heard(1));
    const beforeDelete = await player();
    await remove(first.id);
    const continued = await heard(
      1,
      Math.floor(beforeDelete.positionMs / 1000),
    );
    assertEquals(
      continued.current.current?.entryId,
      beforeDelete.current?.entryId,
    );
    ports.write('podcast-delete-during-playback', {
      before: beforeDelete,
      after: continued,
    });
    await until(
      player,
      (value) =>
        value.current?.entryId !== items[1].entryId &&
        value.state === 'playing',
      'advance after the deleted playing copy',
    );
    await ports.restart();
    const { podcast } = await api<{ podcast: Podcast }>(
      'GET',
      `/podcasts/${ports.channelId}`,
    );
    ports.write('podcast-browser-start', { episode: second.id });
    const browser = await Promise.all([
      ports.browsers().episodeAlone(podcast, await episode(second.id)),
      ports.wait(16000),
    ]);
    ports.write('podcast-browser-alone-checked', { result: browser[0] });
    // Return a copy for seeded mixed-queue actions without changing occurrence IDs.
    await download(first.id);
    ports.write('podcast-scenarios-complete', { facts: await snapshot() });
  }
  return { snapshot, scenario, download, remove, refresh, mix, episodes };
}
