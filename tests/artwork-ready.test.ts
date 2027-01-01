import { assert, assertEquals } from '@std/assert';
import { projectEvents } from '../layers/melofon/events.ts';
import type { ArtworkRef } from '../src/artwork.ts';
import { concernsArtwork } from '../src/artwork/background.ts';
import type { NotifyAudience } from '../src/notify.ts';
import {
  type ArtworkLibrary,
  artworkLibrary,
  picture,
} from './helpers/artwork-library.ts';

type Told = { types: string[]; ids: string[]; audience: NotifyAudience };

async function songs(f: ArtworkLibrary, count: number) {
  for (let n = 0; n < count; n++) {
    await f.song(`Artist/${n}/1.mp3`);
    await f.write(`Artist/${n}/cover.png`, picture(n));
  }
  await f.scan();
  return await f.songIds();
}
async function person(f: ArtworkLibrary, username: string) {
  const admin = (await f.store.users.credentials({ username: 'admin' }))!.user;
  const id = crypto.randomUUID();
  await f.store.users.create(admin.id, {
    id,
    username,
    passwordEnc: 'x',
    role: 'user',
  });
  return id;
}
/** What is announced about finished pictures during `work`. */
async function announced(
  f: ArtworkLibrary,
  work: () => Promise<unknown>,
): Promise<Told[]> {
  const told: Told[] = [];
  const stop = f.notify.subscribe((types, keys, audience) => {
    for (const type of ['playlists', 'radioStations']) {
      if (types.includes(type)) {
        told.push({ types, ids: keys![type].toSorted(), audience });
      }
    }
  });
  await work();
  stop();
  return told;
}
const start = (f: ArtworkLibrary) =>
  f.start({ pictured: (ids) => f.playlists.pictured(ids) });

Deno.test('a page of playlists draws its first four new collages, and the others are announced when they are ready', async () => {
  const f = await artworkLibrary();
  try {
    const ids = await songs(f, 6);
    await start(f);
    await f.state.set('artwork.maxQueuedResizes', '100');
    const refs: ArtworkRef[] = [];
    // The inventory hears of them only later.
    for (const id of ids) {
      const { after } = await f.store.playlists.create('admin', 'List', [id]);
      refs.push({ kind: 'playlist', id: after.id });
    }
    const user = { username: 'admin' };
    const read = async () =>
      (await f.artwork.describePage(refs, user)).map((d) =>
        d.kind === 'image' ? !!d.descriptor.thumbHash : null
      );
    const doubted: ArtworkRef[] = [];
    const first = await f.artwork.describePage(refs, {
      ...user,
      uncertain: (ref) => doubted.push(ref),
    });
    assertEquals(first.map((d) => d.kind), [
      ...Array(4).fill('image'),
      ...Array(2).fill('missing'),
    ]);
    assertEquals(doubted, refs.slice(4));
    const told = await announced(f, f.look);
    assertEquals(
      [...new Set(told.flatMap(({ ids }) => ids))].toSorted(),
      [
        ...refs.map(({ id }) => id),
      ].toSorted(),
    );
    assertEquals(await read(), Array(6).fill(true));
    // Once each: neither the announcement nor another look repeats it.
    assertEquals(await announced(f, f.look), []);
    assertEquals(await announced(f, () => start(f)), []);
  } finally {
    await f.close();
  }
});

Deno.test('a finished collage is announced only to those who may see its playlist', async () => {
  const f = await artworkLibrary();
  try {
    const [song] = await songs(f, 1);
    const [alice, bob] = [await person(f, 'alice'), await person(f, 'bob')];
    const list = async (owner: string, visible = false) =>
      (await f.playlists.create(owner, 'List', [song], visible)).id;
    const [hers, his, open] = [
      await list('alice'),
      await list('bob'),
      await list('bob', true),
    ];
    const types = ['playlists'];
    const told = await announced(f, () => start(f));
    const order = (rows: Told[]) =>
      rows.toSorted((a, b) =>
        JSON.stringify(a.audience) < JSON.stringify(b.audience) ? -1 : 1
      );
    assertEquals(
      order(told),
      order([
        { types, ids: [open], audience: 'all' },
        { types, ids: [hers], audience: { userId: alice } },
        { types, ids: [his], audience: { userId: bob } },
        { types, ids: [hers, his].toSorted(), audience: 'admins' },
      ]),
    );
  } finally {
    await f.close();
  }
});

Deno.test('the drawn tile of a station is announced, too', async () => {
  const f = await artworkLibrary();
  try {
    const station = await f.radio.create({
      name: 'Station',
      streamUrl: 'https://radio.test/1',
      homePageUrl: null,
    });
    assert(!('invalid' in station));
    assertEquals(await announced(f, () => start(f)), [
      { types: ['radioStations'], ids: [station.id], audience: 'all' },
    ]);
  } finally {
    await f.close();
  }
});

Deno.test('a collage whose preview is already known is announced when it is drawn', async () => {
  const f = await artworkLibrary();
  try {
    const [song] = await songs(f, 1);
    const { id } = await f.playlists.create('admin', 'List', [song]);
    await start(f);
    // Its facts are gone, as after a failed save. The preview is still there.
    const { sources } = f.store.artwork;
    f.store.artwork.sources = async (keys) => {
      const found = await sources(keys);
      found.delete(`playlist:${id}`);
      return found;
    };
    await f.playlists.update('admin', id, { comment: 'Look again' });
    assertEquals(
      (await announced(f, f.look)).flatMap(({ ids }) => ids),
      [id, id],
      'its owner and the admins',
    );
  } finally {
    await f.close();
  }
});

Deno.test('a finished picture makes apps read the playlists or stations again, and no other list', () => {
  assertEquals(projectEvents(['playlists'], { playlists: ['a'] }), [
    { collection: 'playlists', change: { ids: ['a'], aspects: [] } },
  ]);
  assertEquals(projectEvents(['radioStations'], { radioStations: ['b'] }), [
    { collection: 'radio-stations', change: { ids: ['b'], aspects: [] } },
  ]);
  // Nor is it a reason for the inventory to look again, unlike an edit.
  const keys = { playlists: ['a'] };
  assertEquals(concernsArtwork(['playlists'], keys), false);
  assertEquals(concernsArtwork(['library'], keys), true);
});

/** The owners of playlists cannot be read from now on. Returns how often they
 * were asked for, and a way to end that. */
function ownersFail(f: ArtworkLibrary) {
  const { owners } = f.store.playlists;
  const failure = {
    asked: 0,
    end: () => void (f.store.playlists.owners = owners),
  };
  f.store.playlists.owners = () => {
    failure.asked++;
    return Promise.reject(new Error('disk'));
  };
  return failure;
}

Deno.test('a notice whose readers cannot be found comes with the next pass, and nothing comes twice', async () => {
  const f = await artworkLibrary();
  try {
    const [song] = await songs(f, 1);
    const { id } = await f.playlists.create('admin', 'List', [song], true);
    const station = await f.radio.create({
      name: 'Station',
      streamUrl: 'https://radio.test/1',
      homePageUrl: null,
    });
    assert(!('invalid' in station));
    const failure = ownersFail(f);
    assertEquals(await announced(f, () => start(f)), [
      { types: ['radioStations'], ids: [station.id], audience: 'all' },
    ]);
    assertEquals(failure.asked, 1);
    assertEquals(await f.open(), [], 'the pictures themselves are done');
    failure.end();
    // Nothing is left to draw, so the notice is all that this pass does.
    assertEquals(await announced(f, f.look), [
      { types: ['playlists'], ids: [id], audience: 'all' },
    ]);
    assertEquals(await announced(f, f.look), []);
  } finally {
    await f.close();
  }
});

Deno.test('notices which cannot be sent are tried again with new ones, not for every picture', async () => {
  const f = await artworkLibrary();
  try {
    const [song] = await songs(f, 1);
    await start(f);
    const ids: string[] = [];
    for (let n = 0; n < 23; n++) {
      const { after } = await f.store.playlists.create(
        'admin',
        'List',
        [song],
        true,
      );
      ids.push(after.id);
    }
    const failure = ownersFail(f);
    assertEquals(await announced(f, f.look), []);
    assertEquals(failure.asked, 2, 'after 20 pictures and at the end');
    failure.end();
    assertEquals(await announced(f, f.look), [
      { types: ['playlists'], ids: ids.toSorted(), audience: 'all' },
    ]);
  } finally {
    await f.close();
  }
});

for (
  const [who, draw] of [
    [
      'a list',
      (f, refs) => f.artwork.describePage(refs, { username: 'admin' }),
    ],
    [
      'the picture itself',
      (f, refs) =>
        Promise.all(
          refs.map((ref) => f.artwork.get(ref, { username: 'admin' })),
        ),
    ],
  ] as [string, (f: ArtworkLibrary, refs: ArtworkRef[]) => Promise<unknown>][]
) {
  Deno.test(`what somebody's request for ${who} draws is announced to the others, too`, async () => {
    const f = await artworkLibrary();
    try {
      const [song] = await songs(f, 1);
      await f.playlists.create('admin', 'First', [song]);
      const first = await f.radio.create({
        name: 'Station',
        streamUrl: 'https://radio.test/1',
        homePageUrl: null,
      });
      assert(!('invalid' in first));
      await start(f);
      // The same cover makes the same collage, so its preview is known.
      const list = await f.store.playlists.create('admin', 'B', [song], true);
      const station = await f.store.radio.create({
        name: 'Station',
        streamUrl: 'https://radio.test/1',
        homePageUrl: null,
      });
      const refs: ArtworkRef[] = [
        { kind: 'playlist', id: list.after.id },
        { kind: 'radio', id: station.id },
      ];
      const ask = async () => {
        await draw(f, refs);
        await f.artwork.idle();
        await f.idle();
      };
      const sorted = (told: Told[]) =>
        told.toSorted((a, b) => a.types[0] < b.types[0] ? -1 : 1);
      assertEquals(sorted(await announced(f, ask)), [
        { types: ['playlists'], ids: [list.after.id], audience: 'all' },
        { types: ['radioStations'], ids: [station.id], audience: 'all' },
      ]);
      assertEquals(await announced(f, ask), [], 'once');
      // One which only fell out of the cache is no news.
      await Deno.remove(`${f.dir}/cache/images`, { recursive: true });
      assertEquals(await announced(f, ask), []);
    } finally {
      await f.close();
    }
  });
}

Deno.test('playlists with the same picture are all announced when its preview is ready', async () => {
  const f = await artworkLibrary();
  try {
    const [song] = await songs(f, 1);
    const refs: ArtworkRef[] = [];
    for (let n = 0; n < 23; n++) {
      const { id } = await f.playlists.create('admin', 'List', [song], true);
      refs.push({ kind: 'playlist', id });
    }
    // They were read before the inventory looked at them, in two pages.
    for (const ref of refs) {
      await f.artwork.describePage([ref], { username: 'admin' });
    }
    await f.artwork.idle();
    const told = await announced(f, () => start(f));
    assertEquals(
      told.flatMap(({ ids }) => ids).toSorted(),
      refs.map(({ id }) => id).toSorted(),
    );
  } finally {
    await f.close();
  }
});
