import { assertEquals } from '@std/assert';
import {
  playbackMediaOptions,
  queueMediaPayload,
} from '../layers/melofon/now-playing.ts';
import type {
  ArtworkRef,
  HatContext,
  PlayerQueueEntry,
} from '../layers/melofon/types.ts';

Deno.test('episode queue covers join the reply artwork page, including repeated podcasts', async () => {
  const pages: ArtworkRef[][] = [];
  const context = {
    state: { user: { username: 'listener' } },
    app: {
      publicAddress: { prefix: () => Promise.resolve('/music') },
      artwork: {
        lastKnown(refs: ArtworkRef[]) {
          pages.push(refs);
          return Promise.resolve(refs.map(() => ({ kind: 'missing' })));
        },
        describe() {
          throw new Error('queue artwork must use its page');
        },
        describePage() {
          throw new Error('native playback must use the core-held view');
        },
      },
    },
  } as unknown as HatContext;
  const rows: PlayerQueueEntry[] = [1, 2].map((id) => ({
    id,
    reference: { kind: 'episode', id: `episode-${id}` },
    facts: {
      kind: 'episode',
      channelId: 'podcast-one',
      title: `Episode ${id}`,
      artistName: 'Show',
      durationMs: 5000,
    },
  }));
  const options = await playbackMediaOptions(context, rows);
  const shown = await Promise.all(
    rows.map((row) => queueMediaPayload(row, options)),
  );
  assertEquals(pages, [[
    { kind: 'podcast', id: 'podcast-one' },
    { kind: 'podcast', id: 'podcast-one' },
  ]]);
  assertEquals(shown.map((row) => row.kind), ['episode', 'episode']);
});
