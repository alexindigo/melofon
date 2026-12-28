import type {
  Episode,
  Podcast,
  SavedQueueSnapshot,
} from '../../web/src/protocol/types.ts';

export function podcastFacts(channels: Podcast[], episodes: Episode[]) {
  return {
    channels: channels.map(({ id, feedUrl, title }) => ({ id, feedUrl, title }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    episodes: episodes.map(({ id, podcastId, title, status, streamUrl }) => ({
      id,
      podcastId,
      title,
      status,
      hasCopy: !!streamUrl,
    })).sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export function podcastLosses(
  before: ReturnType<typeof podcastFacts>,
  after: ReturnType<typeof podcastFacts>,
) {
  const lost: string[] = [];
  if (JSON.stringify(before.channels) !== JSON.stringify(after.channels)) {
    lost.push('podcast subscriptions changed');
  }
  if (JSON.stringify(before.episodes) !== JSON.stringify(after.episodes)) {
    lost.push('podcast episodes or downloaded copies changed');
  }
  return lost;
}

export function browserQueueFacts(snapshot: SavedQueueSnapshot) {
  const queue = snapshot.queue;
  return queue
    ? {
      songIds: queue.songIds,
      currentIndex: queue.currentIndex,
      positionMs: queue.positionMs,
    }
    : null;
}

/** Paused audio is not an acknowledgement that its bookmark reached the server. */
export function pauseSaved(
  before: SavedQueueSnapshot,
  after: SavedQueueSnapshot,
  positionMs: number,
) {
  return after.version > before.version && after.queue !== null &&
    after.queue.positionMs === Math.round(positionMs) &&
    after.queue.currentIndex === before.queue?.currentIndex &&
    JSON.stringify(after.queue.songIds) ===
      JSON.stringify(before.queue?.songIds);
}

export async function waitForSavedPause(ports: {
  read(): Promise<SavedQueueSnapshot>;
  before: SavedQueueSnapshot;
  positionMs: number;
  wait(): Promise<void>;
}) {
  const deadline = Date.now() + 30000;
  while (true) {
    const snapshot = await ports.read();
    if (pauseSaved(ports.before, snapshot, ports.positionMs)) return snapshot;
    if (Date.now() >= deadline) {
      throw new Error(`Paused bookmark was not acknowledged: ${
        JSON.stringify({
          before: ports.before,
          last: snapshot,
          positionMs: ports.positionMs,
        })
      }`);
    }
    await ports.wait();
  }
}
