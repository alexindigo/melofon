import { assertEquals } from '@std/assert';
import { episodeFixture } from './helpers/episode-playback.ts';
import { exact } from './helpers/concurrent-playback.ts';
import { add, people, position } from './helpers/podcast-progress-control.ts';
import { pcmOrigin } from '../src/pcm-origin.ts';

for (const alias of [false, true]) {
  Deno.test(`podcast app ${alias ? 'old alias' : 'ID'} place reaches decoded speaker; speaker place reaches app`, async () => {
    const t = await episodeFixture([4410, 4410], [44100 * 3 + 77], {
      allLayers: true,
    });
    try {
      const f = t.f.server.f;
      const { alice } = await people(f), id = t.episodes[0].id;
      const rest = async function rest(
        operation: string,
        params: Record<string, string> = {},
      ) {
        const query = new URLSearchParams({
          u: 'admin',
          p: 'password-admin',
          c: 'speaker-proof',
          v: '1.16.1',
          f: 'json',
          ...params,
        });
        const r = await f.request(`/rest/${operation}.view?${query}`);
        assertEquals(r.status, 200);
        const body = (await r.json())['subsonic-response'];
        assertEquals(body.status, 'ok', JSON.stringify(body));
        return body;
      };
      await rest('createBookmark', {
        id: alias ? `stream-${id}` : id,
        position: '500',
      });
      assertEquals((await position(alice, id)).positionMs, 500);
      await add(alice, [id]);
      await t.stopped();
      exact(
        t.played(),
        t.audio[0].subarray(44 + Number(pcmOrigin({ startMs: 500 })) * 4),
      );
      // Explicit speaker seek on a paused occurrence is a moved speaker fact.
      await add(alice, [id], 1, false);
      await alice('/players/1/seek', 'POST', { positionMs: 750 });
      await alice('/players/1/pause', 'POST', {});
      await f.podcastProgress.drain();
      assertEquals((await position(alice, id)).positionMs, 750);
      assertEquals(
        (await rest('getBookmarks')).bookmarks.bookmark[0].position,
        750,
      );
      const lists = [
        (await rest('getPodcasts')).podcasts.channel[0].episode,
        (await rest('getNewestPodcasts')).newestPodcasts.episode,
        [(await rest('getPodcastEpisode', { id })).podcastEpisode],
      ];
      for (const rows of lists) {
        assertEquals(
          rows.find((row: { id: string }) => row.id === id).bookmarkPosition,
          750,
        );
      }
    } finally {
      await t.close();
    }
  });
}
