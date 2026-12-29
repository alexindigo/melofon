import { assertEquals } from '@std/assert';
import { openStore, type Store } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { killAfterEveryStatement } from './helpers/kills.ts';

async function places(store: Store): Promise<string[]> {
  return (await rawSql(store).all<{ place: string }>(
    `SELECT user_id || ' ' || episode_id || ' ' || position_ms AS place
     FROM podcast_progress ORDER BY place`,
  )).map(({ place }) => place);
}

async function person(store: Store, id: string): Promise<void> {
  await rawSql(store).run(
    `INSERT INTO users (id, name, name_key, password_enc, role, created_at)
     VALUES ('${id}', '${id}', '${id}', 'x', 'user', now())`,
  );
}

async function podcast(store: Store, name: string) {
  const channel = await store.podcasts.add(`https://${name}.test/feed`);
  await store.podcasts.saveFeed(channel.id, {
    title: name,
    description: null,
    imageUrl: null,
    episodes: [{
      guid: name,
      title: name,
      description: null,
      publishDate: null,
      enclosureUrl: `https://${name}.test/1.mp3`,
      contentType: 'audio/mpeg',
      enclosureLength: null,
      duration: 3600,
    }],
  }, 1);
  const [episode] = await store.podcasts.episodes(channel.id);
  return { channel: channel.id, episode: episode.id };
}

/** Deletes as v0.5.8 did, which does not know the table with the places. */
async function deleteAsBefore(
  store: Store,
  gone: { person: string; channel: string },
): Promise<void> {
  const sql = rawSql(store);
  await sql.run(`DELETE FROM users WHERE id = '${gone.person}'`);
  await sql.run(
    `DELETE FROM podcast_episodes WHERE channel_id = '${gone.channel}'`,
  );
  await sql.run(`DELETE FROM podcast_channels WHERE id = '${gone.channel}'`);
}

Deno.test('a start removes places of deleted people and podcasts, and no others', async () => {
  const root = await Deno.makeTempDir({ prefix: 'melofon-progress-left-' });
  const dir = `${root}/data`;
  let store = await openStore(dir);
  try {
    await person(store, 'alice');
    await person(store, 'bob');
    const kept = await podcast(store, 'kept');
    const gone = await podcast(store, 'gone');
    for (const user of ['alice', 'bob']) {
      for (const { episode } of [kept, gone]) {
        await store.podcastProgress.set(user, episode, {
          positionMs: 5000,
          isPlayed: false,
          changedAtMs: 1,
        });
      }
    }
    // Unreachable feed, removed download and no library at all: still there.
    await store.podcasts.fail(kept.channel, 'Offline', 2);
    await store.podcasts.finish(kept.episode, { status: 'deleted' });
    const all = await places(store);
    await store.close();
    store = await openStore(dir);
    assertEquals(await places(store), all, 'nobody was deleted');

    await deleteAsBefore(store, { person: 'bob', channel: gone.channel });
    assertEquals(await places(store), all, 'the older version leaves them');
    await store.close();
    const kills = await killAfterEveryStatement(
      dir,
      `${root}/kills`,
      async () => {
        await (await openStore(dir)).close();
      },
    );
    const expected = [`alice ${kept.episode} 5000`];
    for (const at of [dir, ...kills.map((kill) => kill.dir)]) {
      store = await openStore(at);
      assertEquals(await places(store), expected);
      await store.close();
    }
    store = await openStore(dir);
    // A later trip back to the older version is cleaned up as well.
    await rawSql(store).run(`DELETE FROM users WHERE id = 'alice'`);
    await store.close();
    store = await openStore(dir);
    assertEquals(await places(store), []);
  } finally {
    await store.close();
    await Deno.remove(root, { recursive: true });
  }
});
