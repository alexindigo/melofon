import { assert, assertEquals } from '@std/assert';
import { createBookmarks } from '../web/src/client/bookmarks.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import { playbackFixture, settled } from './helpers/web-playback.ts';

const first = '/me/bookmarks?offset=0&limit=50';
const path = '/me/bookmarks/track';
const bookmark = { songId: 'track', positionMs: 2400, comment: 'start here' };

function page(bookmarks: object[], offset = 0, total = bookmarks.length) {
  return { bookmarks, offset, total };
}

Deno.test('finds a bookmark on a later page, applies edits, and refreshes after an overlapping update', async () => {
  const fixture = playbackFixture();
  const bookmarks = createBookmarks(fixture);
  const shown = bookmarks.show('track');
  fixture.take(first).reply(page([{ songId: 'other' }], 0, 2));
  await settled();
  fixture.take('/me/bookmarks?offset=1&limit=50').reply(page([bookmark], 1, 2));
  await shown;
  assertEquals(bookmarks.state.bookmark?.songId, 'track');
  assertEquals(bookmarks.state.bookmark?.positionMs, 2400);

  const save = bookmarks.save('track', 6043.9);
  const put = fixture.take(path, 'PUT');
  assertEquals(put.options.body, { positionMs: 6044, comment: 'start here' });
  fixture.change({ bookmarks: { ids: ['track'], aspects: ['position'] } });
  assertEquals(fixture.calls.length, 0);
  put.reply({ bookmark: { ...bookmark, positionMs: 6044 } });
  await save;
  fixture.take(first).reply(page([{ ...bookmark, positionMs: 8100 }]));
  await settled();
  assertEquals(bookmarks.state.bookmark?.positionMs, 8100);

  const remove = bookmarks.remove('track');
  fixture.take(path, 'DELETE').reject(new ApiError(404, { code: 'not_found' }));
  await remove;
  assertEquals(bookmarks.state.bookmark, null);
});

Deno.test('bookmark replies cannot overwrite a different song or session', async () => {
  const fixture = playbackFixture();
  const bookmarks = createBookmarks(fixture);
  const firstSong = bookmarks.show('track');
  const stale = fixture.take(first);
  const secondSong = bookmarks.show('next');
  assert(stale.options.signal?.aborted);
  fixture.take(first).reply(page([]));
  stale.reply(page([bookmark]));
  await Promise.all([firstSong, secondSong]);
  assertEquals(bookmarks.state.songId, 'next');
  assertEquals(bookmarks.state.bookmark, null);

  const write = bookmarks.save('next', 123);
  const put = fixture.take('/me/bookmarks/next', 'PUT');
  fixture.api.advanceGeneration();
  await bookmarks.show(null);
  assert(put.options.signal?.aborted);
  put.reply({ bookmark: { songId: 'next', positionMs: 123 } });
  await write;
  assertEquals(bookmarks.state.bookmark, null);
  assertEquals(fixture.calls.length, 0);
});

Deno.test('Settings bookmark removal follows an in-flight save of the same song', async () => {
  const fixture = playbackFixture();
  const bookmarks = createBookmarks(fixture);
  const shown = bookmarks.show('track');
  fixture.take(first).reply(page([bookmark]));
  await shown;

  const save = bookmarks.save('track', 6000);
  const put = fixture.take(path, 'PUT');
  const removal = bookmarks.removeSaved('track');
  assertEquals(fixture.calls.length, 0);

  put.reply({ bookmark: { ...bookmark, positionMs: 6000 } });
  await save;
  fixture.take(path, 'DELETE').reply(undefined);
  await removal;
  fixture.take(first).reply(page([]));
  await settled();
  assertEquals(bookmarks.state.bookmark, null);
});
