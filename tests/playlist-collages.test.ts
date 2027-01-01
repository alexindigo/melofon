import { assert, assertEquals } from '@std/assert';
import type { ArtworkDescription, ArtworkRef } from '../src/artwork.ts';
import { imageHash } from '../src/images.ts';
import {
  type ArtworkLibrary,
  artworkLibrary,
  picture,
} from './helpers/artwork-library.ts';

const ref = (id: string): ArtworkRef => ({ kind: 'playlist', id });
const hash = (text: string) => imageHash(new TextEncoder().encode(text));

/** Albums with a cover each, and the id and song of every one. */
async function albums(f: ArtworkLibrary, count: number) {
  for (let n = 0; n < count; n++) {
    const album = `Artist/Album ${String(n).padStart(2, '0')}`;
    await f.song(`${album}/1.mp3`);
    await f.write(`${album}/cover.png`, picture(n));
  }
  await f.scan();
  const songs = (await f.store.catalog.scanFilesSnapshot())
    .toSorted((a, b) => a.path < b.path ? -1 : 1);
  return await Promise.all(songs.map(async ({ id }, n) => ({
    id: (await f.store.catalog.getSong(id))!.albumId!,
    song: id,
    cover: await imageHash(picture(n)),
  })));
}
async function person(f: ArtworkLibrary, name: string) {
  const admin = (await f.store.users.credentials({ username: 'admin' }))!.user;
  await f.store.users.create(admin.id, {
    id: crypto.randomUUID(),
    username: name,
    passwordEnc: 'x',
    role: 'user',
  });
}

Deno.test('collages: four albums chosen by the revision of their playlist, alone as on a page', async () => {
  const f = await artworkLibrary();
  try {
    const all = await albums(f, 9);
    const lists = [];
    for (const count of [9, 1, 6, 4]) {
      lists.push(
        await f.playlists.create(
          'admin',
          `List ${count}`,
          all.slice(0, count).map((album) => album.song),
        ),
      );
    }
    const user = { username: 'admin' };
    const refs = lists.map(({ id }) => ref(id));
    const drawn = await f.artwork.describePage(refs, user);
    await f.artwork.idle();
    for (const [i, { id, changedAtMs, trackIds }] of lists.entries()) {
      // Written out here, so that no upgrade draws other pictures.
      const ranked = await Promise.all(
        all.slice(0, trackIds.length).map(async (album) => ({
          ...album,
          rank: await hash(`${id}:${changedAtMs}:${album.id}`),
        })),
      );
      const covers = ranked.toSorted((a, b) => a.rank < b.rank ? -1 : 1)
        .slice(0, 4).map((album) => album.cover);
      const stored = await f.store.artwork.get(`playlist:${id}`);
      assertEquals(
        stored?.signature,
        `${await hash(
          `playlist-v1:${id}:${changedAtMs}:600:${covers.join(':')}`,
        )}.png`,
      );
      const shown = await f.artwork.snapshot(refs[i], user);
      assert(shown.kind === 'image' && drawn[i].kind === 'image');
      assertEquals(shown.descriptor, drawn[i].descriptor);
      assertEquals(await f.artwork.describe(refs[i], user), drawn[i]);
    }
    assertEquals(
      await f.artwork.describePage([...refs, refs[0]].toReversed(), user),
      [...drawn, drawn[0]].toReversed(),
    );
  } finally {
    await f.close();
  }
});

Deno.test('collages: nothing of a playlist is read for somebody who may not see it', async () => {
  const f = await artworkLibrary();
  try {
    const all = await albums(f, 4);
    await person(f, 'bob');
    await person(f, 'carol');
    const list = async (owner: string, n: number, visible = false) =>
      (await f.playlists.create(
        owner,
        `${owner} ${n}`,
        [all[n].song],
        visible,
      )).id;
    const hidden = await list('carol', 0);
    const shared = await list('carol', 1, true);
    const own = await list('bob', 2);
    const refs = [hidden, shared, own, crypto.randomUUID()].map(ref);
    const kinds = async (username?: string) =>
      (await f.artwork.describePage(refs, { username })).map((d) => d.kind);
    assertEquals(await kinds('admin'), ['image', 'image', 'image', 'unknown']);
    assertEquals(await kinds('carol'), [
      'image',
      'image',
      'unknown',
      'unknown',
    ]);
    let seen: ArtworkDescription['kind'][] = [];
    const asked = await f.statements(async () => {
      seen = await kinds('bob');
    });
    assertEquals(seen, ['unknown', 'image', 'image', 'unknown']);
    const secrets = [all[0].id, all[0].song, `playlist:${hidden}`, 'Album 00'];
    assertEquals(
      asked.filter((sql) =>
        secrets.some((secret) => sql.includes(secret)) ||
        /playlist_tracks/.test(sql) && sql.includes(hidden)
      ),
      [],
    );
    assertEquals(await kinds(), refs.map(() => 'unknown'), 'nobody');
    assertEquals(await kinds('nobody'), refs.map(() => 'unknown'));
    // A list which is not public any more is gone for others at once.
    await f.playlists.update('carol', shared, { public: false });
    assertEquals(await kinds('bob'), [
      'unknown',
      'unknown',
      'image',
      'unknown',
    ]);
  } finally {
    await f.close();
  }
});

Deno.test('collages: a playlist without songs or covers has none, beside others which have one', async () => {
  const f = await artworkLibrary();
  try {
    const all = await albums(f, 2);
    await f.song('Artist/Bare/1.mp3');
    await f.scan();
    const known = new Set(all.map((album) => album.song));
    const bare = (await f.songIds()).filter((id) => !known.has(id));
    const ids = [];
    for (const songs of [[], ['gone'], bare, [...bare, all[1].song]]) {
      ids.push((await f.playlists.create('admin', 'List', songs)).id);
    }
    const described = await f.artwork.describePage(ids.map(ref), {
      username: 'admin',
    });
    assertEquals(described.map((d) => d.kind), [
      'missing',
      'missing',
      'missing',
      'image',
    ]);
  } finally {
    await f.close();
  }
});

Deno.test('collages: a folder which cannot be read makes only the playlists with its album uncertain', async () => {
  const f = await artworkLibrary();
  const folder = `${f.root}/Artist/Album 00`;
  try {
    const all = await albums(f, 3);
    const list = async (...of: number[]) =>
      ref(
        (await f.playlists.create('admin', 'List', of.map((n) => all[n].song)))
          .id,
      );
    const refs = [await list(0, 1), await list(1, 2), await list(0)];
    const uncertain = async () => {
      const told = new Set<ArtworkRef>();
      await f.artwork.describePage(refs, {
        username: 'admin',
        uncertain: (ref) => told.add(ref),
      });
      return refs.map((ref) => told.has(ref));
    };
    await Deno.chmod(folder, 0o000);
    assertEquals(await uncertain(), [true, false, true]);
    await Deno.chmod(folder, 0o755);
    await uncertain();
    assertEquals(await uncertain(), [false, false, false]);
  } finally {
    await Deno.chmod(folder, 0o755).catch(() => {});
    await f.close();
  }
});

Deno.test('collages: a reply names what it did not draw, and the background draws that', async () => {
  const f = await artworkLibrary();
  try {
    const all = await albums(f, 6);
    await f.state.set('artwork.maxConcurrentResizes', '1');
    await f.state.set('artwork.maxQueuedResizes', '2');
    const refs: ArtworkRef[] = [];
    for (const album of all) {
      refs.push(ref(
        (await f.playlists.create('admin', 'List', [album.song])).id,
      ));
    }
    const doubted: ArtworkRef[] = [];
    const drawn = await f.artwork.describePage(refs, {
      username: 'admin',
      uncertain: (ref) => doubted.push(ref),
    });
    // One is drawn and two wait. More get in only once one of them is ready.
    assert(drawn.filter((d) => d.kind === 'image').length >= 3);
    assert(drawn.every((d) => d.kind === 'image' || d.kind === 'missing'));
    assertEquals(doubted, refs.filter((_, i) => drawn[i].kind === 'missing'));
    await f.start();
    assertEquals(await f.open(), []);
    for (const ref of refs) {
      const now = await f.artwork.describe(ref, { username: 'admin' });
      assert(now.kind === 'image' && now.descriptor.thumbHash);
    }
  } finally {
    await f.close();
  }
});

Deno.test('collages: a page shows the new one as soon as a playlist or one of its covers changed', async () => {
  const f = await artworkLibrary();
  try {
    const all = await albums(f, 3);
    const songs = all.map((album) => album.song);
    const { id } = await f.playlists.create('admin', 'List', songs.slice(0, 2));
    const user = { username: 'admin' };
    const versions = new Set<string>();
    const shown = async () => {
      const [described] = await f.artwork.describePage([ref(id)], user);
      const picture = await f.artwork.snapshot(ref(id), user);
      assert(described.kind === 'image' && picture.kind === 'image');
      assertEquals(described.descriptor, picture.descriptor);
      versions.add(described.descriptor.version);
    };
    await shown();
    await shown();
    assertEquals(versions.size, 1);
    await f.playlists.setTracks('admin', id, songs);
    await shown();
    assertEquals(versions.size, 2);
    await f.write('Artist/Album 01/cover.png', picture(77));
    await shown();
    assertEquals(versions.size, 3);
  } finally {
    await f.close();
  }
});

Deno.test('collages: a cover which was never seen is read once, however many collages need it', async () => {
  const f = await artworkLibrary();
  const { open } = Deno;
  try {
    const all = await albums(f, 2);
    const refs: ArtworkRef[] = [];
    for (const songs of [[0], [0, 1], [1, 0]]) {
      refs.push(ref(
        (await f.playlists.create(
          'admin',
          'List',
          songs.map((n) => all[n].song),
        )).id,
      ));
    }
    const read: string[] = [];
    Deno.open = (path, options) => {
      if (`${path}`.endsWith('cover.png')) read.push(`${path}`);
      return open(path, options);
    };
    const drawn = await f.artwork.describePage(refs, { username: 'admin' });
    assertEquals(drawn.map((d) => d.kind), ['image', 'image', 'image']);
    assertEquals(read.toSorted(), [
      `${f.root}/Artist/Album 00/cover.png`,
      `${f.root}/Artist/Album 01/cover.png`,
    ]);
  } finally {
    Deno.open = open;
    await f.close();
  }
});
