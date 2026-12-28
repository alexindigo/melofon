import { assert, assertEquals } from '@std/assert';
import { podcastAppsFixture } from './helpers/podcast-apps.ts';
import { podcastAppWeb } from './helpers/podcast-app-web.ts';
import { episodeProgressText } from '../web/src/client/episode-actions.ts';
import { until } from './helpers/concurrent-playback.ts';

/*
 * Source-derived wire tables, NOT idealized clients or phone-execution claims.
 *
 * Tempus: 6f81217f1b18a79820c191a0d65f33d6b69120b6
 * app/src/main/java/com/eddyizm/tempus/ (T):
 * | Action           | Call / position                | Source file:line                         |
 * | Play             | report starting, playing / 0   | T/service/BaseMediaService.kt:764-782      |
 * | Periodic (15 s)  | createBookmark / 15000         | T/service/BaseMediaService.kt:114-119,1409 |
 * | Pause           | bookmark, report / 300000      | T/service/BaseMediaService.kt:591-620      |
 * | Resume          | report playing / 300000        | T/service/BaseMediaService.kt:591-620      |
 * | Last timer      | createBookmark / 1190000       | T/service/MediaManager.java:632-662        |
 * | End             | stopped / 1200000, delete      | T/service/BaseMediaService.kt:623-635,781  |
 *
 * DSub: 449a6dc69180701cf14889c4f156d259488cc98d
 * app/src/main/java/github/daneren2005/dsub/ (D):
 * | Action           | Call / position                | Source file:line                         |
 * | Browse/play     | getPodcasts, streamId as id    | D/service/parser/PodcastEntryParser.java:67-70 |
 * | Pause           | createBookmark / 300000        | D/service/DownloadService.java:1511-1514,2615 |
 * | Resume -> end   | NO final position or scrobble  | D/service/Scrobbler.java:72-74            |
 * | End             | deleteBookmark                 | D/service/DownloadService.java:2111-2118,2487,2562 |
 * | Manual removal  | deleteBookmark                 | D/fragments/SubsonicFragment.java:1784-1795 |
 *
 * Ultrasonic: 77388d8d0f9974657155c479b3079427c8f52bb6
 * ultrasonic/src/main/kotlin/org/moire/ultrasonic/ (U):
 * | Action           | Call / position                | Source file:line                         |
 * | Browse/play     | getPodcasts; playable=streamId | U/domain/APIMusicDirectoryConverter.kt:56-58 |
 * | Play/end        | scrobble false/true (enabled)  | U/service/PlaybackService.kt:828-835; U/service/Scrobbler.kt:27-39 |
 * | Timer (enabled) | createBookmark / 30000         | U/service/PlaybackService.kt:80,799-825   |
 * | Pause (enabled) | createBookmark / 300000        | U/service/PlaybackService.kt:768-774      |
 * | Timer -> end    | createBookmark / 1190000       | U/service/PlaybackService.kt:799-825      |
 * | Transition opt  | deleteBookmark                 | U/service/PlaybackService.kt:735-742      |
 * | Manual removal  | deleteBookmark                 | U/fragment/PlayerFragment.kt:811-824      |
 * Save-on-pause and clear-on-transition default false (U/util/Settings.kt:223-227).
 */
type Step = readonly [call: string, position: number, state?: string];
const sequences: { name: string; steps: readonly Step[]; retained: number }[] =
  [
    {
      name: 'Tempus',
      retained: 1200000,
      steps: [
        ['stream', 0],
        ['reportPlayback', 0, 'starting'],
        ['reportPlayback', 0, 'playing'],
        ['createBookmark', 15000],
        ['createBookmark', 300000],
        ['reportPlayback', 300000, 'paused'],
        ['stream', 300000],
        ['reportPlayback', 300000, 'playing'],
        ['createBookmark', 1190000],
        ['reportPlayback', 1200000, 'stopped'],
        ['deleteBookmark', 0],
      ],
    },
    {
      name: 'DSub (no final save)',
      retained: 300000,
      steps: [
        ['stream', 0],
        ['createBookmark', 300000],
        ['stream', 300000],
        ['deleteBookmark', 0],
      ],
    },
    {
      name: 'DSub (cached old stream ID, no final save)',
      retained: 300000,
      steps: [
        ['stream', 0],
        ['createBookmark', 300000],
        ['stream', 300000],
        ['deleteBookmark', 0],
      ],
    },
    {
      name: 'Ultrasonic (auto-save and clear enabled)',
      retained: 1190000,
      steps: [
        ['stream', 0],
        ['scrobble', 0, 'false'],
        ['createBookmark', 30000],
        ['createBookmark', 300000],
        ['stream', 300000],
        ['createBookmark', 1190000],
        ['scrobble', 0, 'true'],
        ['deleteBookmark', 0],
      ],
    },
    {
      name: 'Ultrasonic (early transition deletion enabled)',
      retained: 300000,
      steps: [
        ['stream', 0],
        ['scrobble', 0, 'false'],
        ['createBookmark', 300000],
        ['deleteBookmark', 0],
      ],
    },
  ];

for (const sequence of sequences) {
  Deno.test(`podcast real-app sequence: ${sequence.name}, web readback and reversible manual removal`, async () => {
    const t = await podcastAppsFixture();
    const web = await podcastAppWeb(t);
    const id = t.episodes[0].id;
    const visible = web.podcasts.openEpisode(id);
    try {
      await until(() => !!visible.state.data);
      const advertised = (await t.rest('getPodcasts')).podcasts.channel[0]
        .episode
        .find((episode: { id: string }) => episode.id === id);
      assertEquals(advertised.streamId, id);
      const appId = sequence.name.includes('cached old')
        ? `stream-${id}`
        : sequence.name.startsWith('Tempus')
        ? advertised.id
        : advertised.streamId;
      // A paused app's place is the input to the ACTUAL web Play implementation.
      await t.rest('createBookmark', { id: appId, position: '300000' });
      await until(() =>
        visible.state.data?.progress?.positionMs === 300000 &&
        visible.state.data.progress.isPlayed === false
      );
      assertEquals(await web.playFresh(id), 300000);
      await web.pauseAt(320000);
      await until(async () =>
        (await t.native(id)).progress?.positionMs === 320000
      );
      assertEquals(
        (await t.rest('getBookmarks')).bookmarks.bookmark[0].position,
        320000,
      );
      const projections = [
        (await t.rest('getPodcasts')).podcasts.channel[0].episode,
        (await t.rest('getNewestPodcasts')).newestPodcasts.episode,
        [(await t.rest('getPodcastEpisode', { id })).podcastEpisode],
      ];
      for (const rows of projections) {
        assertEquals(
          rows.find((row: { id: string }) => row.id === id).bookmarkPosition,
          320000,
        );
      }
      web.local.reset();
      for (const [call, position, state] of sequence.steps) {
        if (call === 'stream') {
          const response = await t.response('stream', { id: appId });
          assertEquals(response.status, 200);
          assert((await response.arrayBuffer()).byteLength > 0);
          continue;
        }
        const params: Record<string, string> = call === 'reportPlayback'
          ? {
            mediaId: appId,
            mediaType: 'podcast',
            positionMs: String(position),
            state: state!,
            c: sequence.name,
          }
          : call === 'scrobble'
          ? { id: appId, submission: state!, c: sequence.name }
          : { id: appId, position: String(position), c: sequence.name };
        assertEquals(
          (await t.rest(call, params)).status,
          'ok',
          `${sequence.name}: ${call}`,
        );
      }
      assertEquals((await t.native(id)).progress.positionMs, sequence.retained);
      await until(() => episodeProgressText(visible.state.data!) === 'Played');
      assertEquals((await t.rest('getBookmarks')).bookmarks.bookmark, []);
      assertEquals(await web.playFresh(id), 0);
      web.local.reset();
      // Manual removal sends the same request; it must preserve the old place.
      await t.rest('createBookmark', { id: appId, position: '300000' });
      await t.rest('deleteBookmark', { id: appId });
      await until(() => visible.state.data?.progress?.isPlayed === true);
      assertEquals(await web.playFresh(id), 0);
      web.local.reset();
      const played = await web.podcasts.episode(
        id,
        new AbortController().signal,
      );
      await web.actions.mark(played, false);
      await until(() => visible.state.data?.progress?.isPlayed === false);
      assertEquals(await web.playFresh(id), 300000);
      assertEquals(
        (await t.rest('getBookmarks')).bookmarks.bookmark[0].position,
        300000,
      );
      assertEquals(web.errors, []);
      assert((await t.f.store.bookmarks.list('bob')).length === 0);
    } finally {
      visible.dispose();
      await web.close();
      await t.close();
    }
  });
}
