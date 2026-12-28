import { assert, assertEquals } from '@std/assert';
import { createPodcasts } from '../web/src/client/podcasts.ts';
import type {
  Episode,
  Me,
  Podcast,
  Server,
} from '../web/src/protocol/types.ts';
import { playbackFixture } from './helpers/web-playback.ts';

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const podcast: Podcast = {
  id: 'show',
  title: 'Show',
  feedUrl: '/feed',
  description: null,
  status: 'completed',
  lastRefreshedAtMs: null,
  artwork: null,
};
const row: Episode = {
  id: 'one /#',
  podcastId: podcast.id,
  title: 'One',
  description: null,
  publishedAtMs: null,
  durationMs: 60000,
  status: 'completed',
  artwork: null,
  progress: { positionMs: 10000, isPlayed: false, changedAtMs: 1 },
};
const point = (id = row.id) => `/podcast-episodes/${encodeURIComponent(id)}`;
const page = (offset = 0) => `/podcasts/show/episodes?offset=${offset}`;

function fixture() {
  const f = playbackFixture();
  let account: Me | null = { id: 'person' } as Me;
  let enabled = true;
  const owner = createPodcasts({
    ...f,
    account: () => account,
    server: () =>
      ({ api: { features: enabled ? ['podcast-progress'] : [] } }) as Server,
  });
  async function channel(rows = [row], total = rows.length) {
    const channel = owner.openChannel(podcast.id);
    f.take('/podcasts/show').reply({ podcast });
    f.take(page()).reply({ episodes: rows, offset: 0, total });
    await settled();
    return channel;
  }
  function change(ids: string[] | '*' = [row.id]) {
    f.change({ 'podcast-progress': { ids, aspects: [] } });
  }
  return {
    ...f,
    owner,
    channel,
    change,
    enabled(value: boolean) {
      enabled = value;
    },
    account(value: Me | null) {
      account = value;
    },
  };
}

Deno.test('visible progress reads only named loaded IDs, preserves depth/order/metadata and silent busy state', async () => {
  const f = fixture();
  const channel = await f.channel([row], 3);
  const second = { ...row, id: 'two', title: 'Two' };
  const more = channel.episodes.more();
  f.take(page(1)).reply({ episodes: [second], offset: 1, total: 3 });
  await more;
  const before = channel.episodes.state.data!;
  f.change(['hidden', row.id]);
  const read = f.take(point());
  assertEquals(f.calls, []);
  assertEquals(channel.episodes.state.busy, false);
  read.reply({
    episode: {
      ...row,
      title: 'Old detail metadata',
      progress: {
        positionMs: 20000,
        isPlayed: false,
        changedAtMs: 2,
      },
    },
  });
  await settled();
  const after = channel.episodes.state.data!;
  assertEquals(after.items.map((e) => e.id), before.items.map((e) => e.id));
  assertEquals([after.offset, after.total], [0, 3]);
  assertEquals(after.items[0].title, 'One');
  assertEquals(after.items[0].progress?.positionMs, 20000);
  assert(after.items[1] === before.items[1]);
  assertEquals(channel.detail.state.busy, false);
  assertEquals(channel.episodes.state.error, null);
  channel.dispose();
});

Deno.test('wildcard reads visible rows once and coalesces duplicate row/current consumers', async () => {
  const f = fixture();
  const channel = await f.channel([row, { ...row, id: 'two' }]);
  const duplicate = await f.channel();
  const current = f.owner.openEpisode(row.id);
  await settled();
  assertEquals(current.state.data?.progress, row.progress);
  assertEquals(f.calls, []);
  f.change('*');
  f.take(point()).reply({
    episode: {
      ...row,
      progress: {
        positionMs: 30000,
        isPlayed: false,
        changedAtMs: 3,
      },
    },
  });
  f.take(point('two')).reply({ episode: { ...row, id: 'two' } });
  await settled();
  assertEquals(f.calls, []);
  assertEquals(current.state.data?.progress?.positionMs, 30000);
  assertEquals(
    duplicate.episodes.state.data?.items[0].progress?.positionMs,
    30000,
  );
  current.dispose();
  duplicate.dispose();
  channel.dispose();
});

Deno.test('current detail away from podcast pages shares its initial read and survives one consumer disposal', async () => {
  const f = fixture();
  const one = f.owner.openEpisode(row.id);
  const read = f.take(point());
  const two = f.owner.openEpisode(row.id);
  assertEquals(f.calls, []);
  one.dispose();
  assertEquals(read.options.signal?.aborted, false);
  read.reply({ episode: row });
  await settled();
  assertEquals(one.state.data, null);
  assertEquals(two.state.data, row);
  two.dispose();
});

Deno.test('completed live details seed repeated layout joins until the last consumer leaves', async () => {
  const f = fixture();
  const compact = f.owner.openEpisode(row.id);
  f.take(point()).reply({ episode: row });
  await settled();
  const expanded = f.owner.openEpisode(row.id);
  await settled();
  assertEquals(expanded.state.data, row);
  assertEquals(f.calls, []);
  compact.dispose();
  const next = f.owner.openEpisode(row.id);
  await settled();
  assertEquals(next.state.data, row);
  assertEquals(f.calls, []);
  expanded.dispose();
  next.dispose();
  const fresh = f.owner.openEpisode(row.id);
  f.take(point()).reply({ episode: row });
  await settled();
  fresh.dispose();
});

Deno.test('a completed-detail join shares pending invalidation and retains the newest published progress', async () => {
  const f = fixture();
  const compact = f.owner.openEpisode(row.id);
  f.take(point()).reply({ episode: row });
  await settled();
  f.change();
  const pending = f.take(point());
  const expanded = f.owner.openEpisode(row.id);
  await settled();
  assertEquals(expanded.state.data?.progress, row.progress);
  assertEquals(f.calls, []);
  const refreshed = { ...row.progress!, changedAtMs: 2 };
  pending.reply({ episode: { ...row, progress: refreshed } });
  await settled();
  assertEquals(compact.state.data?.progress, refreshed);
  assertEquals(expanded.state.data?.progress, refreshed);
  assertEquals(f.calls, []);
  f.change();
  const older = f.take(point());
  const newer = { positionMs: 40000, isPlayed: true, changedAtMs: 4 };
  f.owner.publishProgress(row.id, newer);
  compact.dispose();
  assertEquals(older.options.signal?.aborted, false);
  older.reply({
    episode: { ...row, progress: { ...row.progress!, changedAtMs: 2 } },
  });
  await settled();
  assertEquals(expanded.state.data?.progress, newer);
  const successor = f.owner.openEpisode(row.id);
  await settled();
  assertEquals(successor.state.data?.progress, newer);
  assertEquals(f.calls, []);
  expanded.dispose();
  successor.dispose();
});

Deno.test('loaded episode pages take seed precedence over live detail metadata', async () => {
  const f = fixture();
  const detail = f.owner.openEpisode(row.id);
  f.take(point()).reply({ episode: { ...row, title: 'Detail title' } });
  await settled();
  const channel = await f.channel([{ ...row, title: 'Page title' }]);
  const successor = f.owner.openEpisode(row.id);
  await settled();
  assertEquals(successor.state.data?.title, 'Page title');
  assertEquals(f.calls, []);
  detail.dispose();
  successor.dispose();
  channel.dispose();
});

for (const boundary of ['reset', 'generation', 'failure', 'clear'] as const) {
  Deno.test(`new details do not seed from ${boundary} data`, async () => {
    const f = fixture();
    const old = f.owner.openEpisode(row.id);
    const initial = f.take(point());
    if (boundary === 'failure') initial.reject(new Error('unavailable'));
    else initial.reply({ episode: row });
    await settled();
    if (boundary === 'reset') f.owner.reset();
    if (boundary === 'generation') f.api.advanceGeneration();
    if (boundary === 'clear') old.clear();
    const fresh = f.owner.openEpisode(row.id);
    assertEquals(fresh.state.data, null);
    f.take(point()).reply({ episode: { ...row, title: 'Fresh person' } });
    await settled();
    assertEquals(fresh.state.data?.title, 'Fresh person');
    assertEquals(f.calls, []);
    old.dispose();
    fresh.dispose();
  });
}

Deno.test('overlapping progress events allow one read per ID and publish only the later reply', async () => {
  const f = fixture();
  const channel = await f.channel();
  f.change();
  const first = f.take(point());
  f.change();
  f.change();
  assertEquals(f.calls, []);
  first.reply({
    episode: { ...row, progress: { ...row.progress!, changedAtMs: 2 } },
  });
  await settled();
  assertEquals(channel.episodes.state.data?.items[0].progress?.changedAtMs, 1);
  const last = f.take(point());
  last.reply({
    episode: { ...row, progress: { ...row.progress!, changedAtMs: 3 } },
  });
  await settled();
  assertEquals(channel.episodes.state.data?.items[0].progress?.changedAtMs, 3);
  assertEquals(f.calls, []);
  channel.dispose();
});

Deno.test('an older point reply cannot undo newer published progress', async () => {
  const f = fixture();
  const channel = await f.channel();
  f.change();
  const read = f.take(point());
  f.owner.publishProgress(row.id, {
    positionMs: 40000,
    isPlayed: false,
    changedAtMs: 4,
  });
  read.reply({
    episode: { ...row, progress: { ...row.progress!, changedAtMs: 2 } },
  });
  await settled();
  assertEquals(channel.episodes.state.data?.items[0].progress?.changedAtMs, 4);
  channel.dispose();
});

Deno.test('older full page replies and append snapshots retain newer point progress and page metadata', async () => {
  const f = fixture();
  const channel = await f.channel([row], 2);
  const more = channel.episodes.more();
  const append = f.take(page(1));
  f.change();
  f.take(point()).reply({
    episode: {
      ...row,
      progress: { positionMs: 40000, isPlayed: true, changedAtMs: 4 },
    },
  });
  await settled();
  append.reply({ episodes: [{ ...row, id: 'two' }], offset: 1, total: 2 });
  await more;
  assertEquals(channel.episodes.state.data?.items[0].progress?.changedAtMs, 4);
  const refresh = channel.episodes.refresh();
  const stale = f.take(page());
  stale.reply({
    episodes: [{ ...row, title: 'New metadata' }, { ...row, id: 'two' }],
    offset: 0,
    total: 2,
  });
  await refresh;
  assertEquals(channel.episodes.state.data?.items[0].title, 'New metadata');
  assertEquals(channel.episodes.state.data?.items[0].progress?.changedAtMs, 4);
  channel.dispose();
});

for (const boundary of ['dispose', 'reset', 'generation'] as const) {
  Deno.test(`progress publication is fenced at ${boundary}`, async () => {
    const f = fixture();
    const channel = await f.channel();
    const detail = f.owner.openEpisode(row.id);
    await settled();
    f.change();
    const read = f.take(point());
    if (boundary === 'dispose') {
      detail.dispose();
      channel.dispose();
    }
    if (boundary === 'reset') f.owner.reset();
    if (boundary === 'generation') f.api.advanceGeneration();
    if (boundary !== 'generation') assert(read.options.signal?.aborted);
    read.reply({
      episode: { ...row, progress: { ...row.progress!, changedAtMs: 99 } },
    });
    await settled();
    assertEquals(
      channel.episodes.state.data?.items[0].progress?.changedAtMs ?? null,
      boundary === 'generation' ? 1 : null,
    );
    assertEquals(
      detail.state.data?.progress?.changedAtMs ?? null,
      boundary === 'generation' ? 1 : null,
    );
    detail.dispose();
    channel.dispose();
  });
}

Deno.test('losing the last loaded consumer cancels the point read; late reply cannot seed a new consumer', async () => {
  const f = fixture();
  const channel = await f.channel();
  f.change();
  const old = f.take(point());
  channel.dispose();
  assert(old.options.signal?.aborted);
  const current = f.owner.openEpisode(row.id);
  const next = f.take(point());
  old.reply({
    episode: { ...row, progress: { ...row.progress!, changedAtMs: 99 } },
  });
  next.reply({ episode: row });
  await settled();
  assertEquals(current.state.data?.progress?.changedAtMs, 1);
  current.dispose();
});

Deno.test('feature absence and signed-out progress events are inert', async () => {
  const f = fixture();
  const channel = await f.channel();
  f.enabled(false);
  f.change('*');
  f.enabled(true);
  f.account(null);
  f.change();
  assertEquals(f.calls, []);
  channel.dispose();
});

Deno.test('point read failure retains loaded state silently and a later event can recover', async () => {
  const f = fixture();
  const channel = await f.channel();
  f.change();
  f.take(point()).reject(new Error('read failed'));
  await settled();
  assertEquals(channel.episodes.state.data?.items[0], row);
  assertEquals(channel.episodes.state.busy, false);
  assertEquals(channel.episodes.state.error, null);
  f.change();
  f.take(point()).reply({
    episode: { ...row, progress: { ...row.progress!, changedAtMs: 2 } },
  });
  await settled();
  assertEquals(channel.episodes.state.data?.items[0].progress?.changedAtMs, 2);
  channel.dispose();
});

Deno.test('reconnect discovers public episode/title/download changes and revalidates visible personal progress', async () => {
  const f = fixture();
  const channel = await f.channel();
  const current = f.owner.openEpisode(row.id);
  await settled();
  f.reconnect();
  const publicDetail = f.calls.find((call) => call.path === '/podcasts/show');
  const publicPage = f.calls.find((call) => call.path === page());
  const personal = f.calls.find((call) => call.path === point());
  assert(publicDetail, 'reconnect must discover public podcast metadata');
  assert(publicPage, 'known episode IDs cannot discover a newly added episode');
  assert(personal, 'current detail still uses the shared point owner');
  publicDetail.reply({ podcast: { ...podcast, title: 'Updated show' } });
  publicPage.reply({
    episodes: [
      { ...row, title: 'Updated episode', status: 'deleted' },
      { ...row, id: 'new', title: 'New episode', progress: null },
    ],
    offset: 0,
    total: 2,
  });
  personal.reply({
    episode: {
      ...row,
      progress: {
        positionMs: 20000,
        isPlayed: false,
        changedAtMs: 2,
      },
    },
  });
  await settled();
  assertEquals(f.calls.length, 3);
  assertEquals(channel.detail.state.data?.title, 'Updated show');
  assertEquals(
    channel.episodes.state.data?.items.map((episode) => [
      episode.id,
      episode.title,
      episode.status,
    ]),
    [[row.id, 'Updated episode', 'deleted'], [
      'new',
      'New episode',
      'completed',
    ]],
  );
  assertEquals(
    channel.episodes.state.data?.items[0].progress?.positionMs,
    20000,
  );
  assertEquals(current.state.data?.progress?.positionMs, 20000);
  assertEquals(channel.episodes.state.busy, false);
  current.dispose();
  channel.dispose();
});
