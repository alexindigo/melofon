import { assert, assertEquals } from '@std/assert';
import { apiFixture, error } from './helpers/api.ts';

async function setup() {
  const f = await apiFixture({
    services: ({ store }) => Promise.resolve({ podcasts: store.podcasts }),
  });
  const channel = await f.store.podcasts.add('https://podcast.test/feed');
  await f.store.podcasts.saveFeed(channel.id, {
    title: 'Show',
    description: null,
    imageUrl: null,
    episodes: [{
      guid: 'one',
      title: 'Episode',
      description: null,
      publishDate: null,
      enclosureUrl: 'https://podcast.test/one.mp3',
      contentType: 'audio/mpeg',
      enclosureLength: null,
      duration: 1200,
    }],
  }, 1);
  const [episode] = await f.store.podcasts.episodes(channel.id);
  const alice = (await f.login('bearer')).credential;
  await f.auth.users.create(f.admin.id, {
    username: 'bob',
    password: 'password-bob',
    role: 'user',
  });
  const bob = (await f.login('bearer', 'bob', 'password-bob')).credential;
  return {
    ...f,
    alice,
    bob,
    channel,
    episode,
    path: `/api/v1/podcast-episodes/${episode.id}`,
  };
}

Deno.test('podcast progress HTTP: episode detail and page always carry caller progress', async () => {
  const f = await setup();
  try {
    const detail = await f.get(f.path, f.alice);
    assertEquals(detail.status, 200);
    assertEquals((await detail.json()).episode.progress, null);
    const page = await f.get(
      `/api/v1/podcasts/${f.channel.id}/episodes`,
      f.bob,
    );
    assertEquals((await page.json()).episodes[0].progress, null);
    const a = await f.get(f.path, f.alice);
    const b = await f.get(f.path, f.bob, {
      'If-None-Match': a.headers.get('etag')!,
    });
    assertEquals(b.status, 200, 'equal null progress still varies by identity');
    await a.body?.cancel();
    await b.body?.cancel();
  } finally {
    await f.close();
  }
});

Deno.test('podcast progress HTTP: PUT saves privately, validates and uses normal authentication', async () => {
  const f = await setup();
  try {
    const response = await f.json(
      `${f.path}/progress`,
      'PUT',
      { positionMs: 600000 },
      f.alice,
    );
    assertEquals(response.status, 200, await response.clone().text());
    const { progress } = await response.json();
    assertEquals(progress.positionMs, 600000);
    assertEquals(progress.isPlayed, false);
    assert(Number.isSafeInteger(progress.changedAtMs));
    assertEquals(response.headers.get('cache-control'), 'private, no-store');
    const a = await f.get(f.path, f.alice);
    assertEquals((await a.json()).episode.progress, progress);
    const b = await f.get(f.path, f.bob, {
      'If-None-Match': a.headers.get('etag')!,
    });
    assertEquals(b.status, 200);
    assertEquals((await b.json()).episode.progress, null);
    const marked = await f.json(
      `${f.path}/progress`,
      'PUT',
      { isPlayed: true },
      f.alice,
    );
    assertEquals((await marked.json()).progress.positionMs, 600000);
    const reset = await f.json(
      `${f.path}/progress`,
      'PUT',
      { positionMs: 0 },
      f.alice,
    );
    assertEquals((await reset.json()).progress.isPlayed, false);
    const page = await f.get(
      `/api/v1/podcasts/${f.channel.id}/episodes`,
      f.alice,
    );
    assertEquals((await page.json()).episodes[0].progress.positionMs, 0);
    for (const credential of [f.alice, f.bob]) {
      const read = await f.get(f.path, credential);
      assertEquals(read.headers.get('vary'), 'Cookie, Authorization');
      const cached = await f.get(f.path, credential, {
        'If-None-Match': read.headers.get('etag')!,
      });
      assertEquals(cached.status, 304);
      assertEquals(cached.headers.get('cache-control'), 'private, no-cache');
      assertEquals(cached.headers.get('vary'), 'Cookie, Authorization');
      await read.body?.cancel();
    }
    for (const body of [{}, { positionMs: 0, isPlayed: false }]) {
      await error(
        await f.json(`${f.path}/progress`, 'PUT', body, f.alice),
        400,
        'invalid_field',
      );
    }
    for (
      const positionMs of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '0', null]
    ) {
      await error(
        await f.json(`${f.path}/progress`, 'PUT', { positionMs }, f.alice),
        400,
        'invalid_field',
        'positionMs',
      );
    }
    await error(
      await f.json(`${f.path}/progress`, 'PUT', { isPlayed: 1 }, f.alice),
      400,
      'invalid_field',
      'isPlayed',
    );
    await error(
      await f.json(`${f.path}/progress`, 'PUT', { userId: 'bob' }, f.alice),
      400,
      'unknown_field',
      'userId',
    );
    await error(
      await f.json('/api/v1/podcast-episodes/missing/progress', 'PUT', {
        isPlayed: true,
      }, f.alice),
      404,
      'not_found',
    );
    await error(
      await f.json(`${f.path}/progress`, 'PUT', { positionMs: 0 }),
      401,
      'unauthenticated',
    );
    const cookie = (await f.login()).credential;
    await error(
      await f.json(
        `${f.path}/progress`,
        'PUT',
        { positionMs: 0 },
        cookie,
        'https://other.test',
      ),
      403,
      'origin',
    );
  } finally {
    await f.close();
  }
});

type EventFrame = {
  type: string;
  api?: { features: string[] };
  events?: Record<string, { ids: string[] | '*'; aspects: string[] }>;
};

function socket(f: Awaited<ReturnType<typeof setup>>, credential: string) {
  const ws = new WebSocket(
    `${f.origin.replace('http:', 'ws:')}/api/v1/events`,
    {
      headers: { Authorization: `Bearer ${credential}`, Origin: f.origin },
    },
  );
  const frames: EventFrame[] = [];
  const waiters = new Set<() => void>();
  ws.onmessage = ({ data }) => {
    frames.push(JSON.parse(String(data)));
    for (const notify of waiters) notify();
  };
  function until(predicate: () => boolean) {
    if (predicate()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('WebSocket outcome timeout')),
        10000,
      );
      const changed = () => {
        if (!predicate()) return;
        clearTimeout(timeout);
        waiters.delete(changed);
        resolve();
      };
      waiters.add(changed);
    });
  }
  return {
    frames,
    until,
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      const closed = new Promise<void>((resolve) =>
        ws.addEventListener('close', () => resolve(), { once: true })
      );
      ws.close();
      await closed;
    },
  };
}

Deno.test('podcast progress HTTP: only owner sessions receive committed progress invalidations', async () => {
  const f = await setup();
  const anotherAlice = (await f.login('bearer')).credential;
  const sockets = [f.alice, anotherAlice, f.bob].map((credential) =>
    socket(f, credential)
  );
  try {
    await Promise.all(
      sockets.map((s) =>
        s.until(() => s.frames.some((frame) => frame.type === 'hello'))
      ),
    );
    assert(sockets[0].frames[0].api?.features.includes('podcast-progress'));
    // Bob is the writer, so the unrelated administrator must not see the event.
    const response = await f.json(`${f.path}/progress`, 'PUT', {
      positionMs: 333,
    }, f.bob);
    assertEquals(response.status, 200);
    await response.body?.cancel();
    const marker = crypto.randomUUID();
    f.notify.emit(['players'], { players: [marker] }, 'all');
    await Promise.all(
      sockets.map((s) =>
        s.until(() =>
          s.frames.some((frame) => frame.events?.players?.ids.includes(marker))
        )
      ),
    );
    assertEquals(
      sockets.map((s) =>
        s.frames.flatMap((frame) => frame.events?.['podcast-progress'] ?? [])
      ),
      [
        [],
        [],
        [{ ids: [f.episode.id], aspects: [] }],
      ],
    );
    for (const s of sockets) s.frames.length = 0;
    const aliceResponse = await f.json(`${f.path}/progress`, 'PUT', {
      positionMs: 222,
    }, f.alice);
    await aliceResponse.body?.cancel();
    const second = crypto.randomUUID();
    f.notify.emit(['players'], { players: [second] }, 'all');
    await Promise.all(
      sockets.map((s) =>
        s.until(() =>
          s.frames.some((frame) => frame.events?.players?.ids.includes(second))
        )
      ),
    );
    assertEquals(
      sockets.map((s) =>
        s.frames.flatMap((frame) => frame.events?.['podcast-progress'] ?? [])
      ),
      [
        [{ ids: [f.episode.id], aspects: [] }],
        [{ ids: [f.episode.id], aspects: [] }],
        [],
      ],
    );
  } finally {
    await Promise.all(sockets.map((s) => s.close()));
    await f.close();
  }
});
