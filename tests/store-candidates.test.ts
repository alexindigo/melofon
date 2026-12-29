import { assert, assertEquals, assertRejects } from '@std/assert';
import { openStore, type Store } from '../src/store/index.ts';
import {
  artistPhotoCollision,
  type CandidateInput,
  type LocalVersion,
} from '../src/store/candidates.ts';
import { rawSql } from '../src/store/testing.ts';

const input = (overrides: Partial<CandidateInput> = {}): CandidateInput => ({
  entityType: 'album',
  entityId: 'album',
  kind: 'cover',
  source: 'fixture',
  confidence: 'strong',
  imageHash: 'hash',
  imageExt: 'jpg',
  libraryId: 'lib',
  origin: 'https://fixture/image',
  details: { collectionId: 42, name: "It's music" },
  ...overrides,
});
async function setup(fn: (store: Store, dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-candidates-' });
  const store = await openStore(dir);
  try {
    await fn(store, dir);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test('candidates round-trip plain fields and scope reads by entity type and id', async () => {
  await setup(async (store) => {
    const [candidate] = await store.candidates.addCandidates([
      input({ foundAtMs: 123456 }),
    ]);
    assert(candidate.id.length > 0);
    assertEquals(candidate, {
      ...input(),
      details: { collectionId: 42, name: "It's music" },
      id: candidate.id,
      state: 'open',
      foundAtMs: 123456,
      decidedAtMs: null,
    });
    assertEquals(await store.candidates.candidatesFor('album', 'album'), [
      candidate,
    ]);
    assertEquals(await store.candidates.candidatesFor('song', 'album'), []);
    assertEquals(await store.candidates.candidatesFor('album', 'other'), []);
  });
});

Deno.test('candidates remember rejected entity/source/hash and coalesce concurrent repeat proposals', async () => {
  await setup(async (store) => {
    const [candidate] = await store.candidates.addCandidates([input()]);
    await store.candidates.setState(candidate.id, 'rejected');
    const results = await Promise.all(
      Array.from(
        { length: 10 },
        () => store.candidates.addCandidates([input()]),
      ),
    );
    assertEquals(results.flat(), []);
    assertEquals(
      (await store.candidates.candidatesFor('album', 'album')).length,
      1,
    );
    assertEquals(
      (await store.candidates.addCandidates([
        input({ source: 'other' }),
        input({ entityId: 'other' }),
        input({ imageHash: 'other' }),
        input({ entityType: 'song' }),
      ])).length,
      4,
    );
  });
});

Deno.test('strongestOpen uses strong open matching kind only and newest wins ties deterministically', async () => {
  await setup(async (store) => {
    await store.candidates.addCandidates([
      input({ imageHash: 'old', foundAtMs: 1 }),
      input({ imageHash: 'new', foundAtMs: 2 }),
      input({ imageHash: 'newest', foundAtMs: 2 }),
      input({ imageHash: 'medium', confidence: 'medium', foundAtMs: 3 }),
      input({ imageHash: 'low', confidence: 'low', foundAtMs: 4 }),
      input({
        imageHash: 'local',
        source: 'local',
        confidence: null,
        foundAtMs: 5,
      }),
      input({ imageHash: 'fields', kind: 'fields', foundAtMs: 6 }),
    ]);
    const winner = await store.candidates.strongestOpen(
      'album',
      'album',
      'cover',
    );
    assertEquals(winner?.imageHash, 'newest');
    await store.candidates.setState(winner!.id, 'accepted');
    assertEquals(
      (await store.candidates.strongestOpen('album', 'album', 'cover'))
        ?.imageHash,
      'new',
    );
    assertEquals(
      await store.candidates.strongestOpen('album', 'missing', 'cover'),
      null,
    );
  });
});

Deno.test('artistPhotoCollision finds only another artist claiming the same bytes', () => {
  const claims = [
    { entityId: 'alpha', imageHash: 'shared' },
    { entityId: 'bravo', imageHash: 'other' },
  ];
  assertEquals(artistPhotoCollision('bravo', 'shared', claims), 'alpha');
  assertEquals(artistPhotoCollision('alpha', 'shared', claims), undefined);
  assertEquals(artistPhotoCollision('alpha', 'missing', claims), undefined);
});

Deno.test('artist photo claims ignore superseded open proposals and cover legacy duplicates', async () => {
  await setup(async (store) => {
    const addPhoto = async (
      entityId: string,
      imageHash: string,
      foundAtMs: number,
    ) => {
      const [candidate] = await store.candidates.addCandidates([input({
        entityType: 'artist',
        entityId,
        imageHash,
        foundAtMs,
      })]);
      return candidate;
    };
    const strongestPhoto = (id: string) =>
      store.candidates.strongestOpen('artist', id, 'cover');
    await addPhoto('alpha', 'shared', 1);
    const replacement = await addPhoto('alpha', 'unique', 2);
    const winner = await addPhoto('bravo', 'shared', 3);
    assertEquals(winner.confidence, 'strong');
    assertEquals((await strongestPhoto('alpha'))?.id, replacement.id);
    const duplicate = await addPhoto('charlie', 'shared', 4);
    assertEquals(duplicate.confidence, 'medium');
    assertEquals(duplicate.details.artistPhotoCollision, 'bravo');

    // An older database may already contain two unflagged strong proposals.
    await rawSql(store).run(
      `UPDATE candidates SET confidence = 'strong', details = '{}'
       WHERE entity_id = 'charlie'`,
    );
    assertEquals((await strongestPhoto('bravo'))?.id, winner.id);
    assertEquals(await strongestPhoto('charlie'), null);
    // A user decision outranks either open proposal, even after intake.
    await store.candidates.setState(duplicate.id, 'edited');
    assertEquals(await strongestPhoto('bravo'), null);
    assertEquals(
      (await store.candidates.acceptedArtistPhotos(['charlie'])).get('charlie')
        ?.id,
      duplicate.id,
    );
    await store.candidates.setState(duplicate.id, 'rejected');
    assertEquals((await strongestPhoto('bravo'))?.id, winner.id);
  });
});

Deno.test('replacing an accepted artist photo releases its previous hash claim', async () => {
  await setup(async (store) => {
    const [original, replacement] = await store.candidates.addCandidates([
      input({ entityType: 'artist', entityId: 'alpha', imageHash: 'old' }),
      input({ entityType: 'artist', entityId: 'alpha', imageHash: 'new' }),
    ]);
    await store.candidates.setState(original.id, 'accepted');
    await store.candidates.setState(replacement.id, 'edited');
    // Equal decision times must pick the later sequence.
    await rawSql(store).run(
      `UPDATE candidates SET decided_at = to_timestamp(1) WHERE entity_id = 'alpha'`,
    );
    assertEquals(
      (await store.candidates.acceptedArtistPhotos(['alpha'])).get('alpha')?.id,
      replacement.id,
    );

    const [released, claimed] = await store.candidates.addCandidates([
      input({ entityType: 'artist', entityId: 'bravo', imageHash: 'old' }),
      input({ entityType: 'artist', entityId: 'charlie', imageHash: 'new' }),
    ]);
    assertEquals(released.confidence, 'strong');
    assertEquals(released.details.artistPhotoCollision, undefined);
    assertEquals(
      (await store.candidates.strongestOpen('artist', 'bravo', 'cover'))?.id,
      released.id,
    );
    assertEquals(claimed.confidence, 'medium');
    assertEquals(claimed.details.artistPhotoCollision, 'alpha');
  });
});

Deno.test('an accepted photo keeps its claim when its owner receives another proposal', async () => {
  await setup(async (store) => {
    const [owner, duplicate] = await store.candidates.addCandidates([
      input({ entityType: 'artist', entityId: 'owner', imageHash: 'shared' }),
      input({ entityType: 'artist', entityId: 'other', imageHash: 'shared' }),
    ]);
    await store.candidates.setState(owner.id, 'accepted');
    // Before collision guarding, this duplicate could already be strong.
    await rawSql(store).run(
      `UPDATE candidates SET confidence = 'strong' WHERE id = '${duplicate.id}'`,
    );
    const [again] = await store.candidates.addCandidates([
      input({
        entityType: 'artist',
        entityId: 'owner',
        imageHash: 'shared',
        source: 'another source',
      }),
    ]);
    assertEquals(again.confidence, 'strong');
    assertEquals(again.details.artistPhotoCollision, undefined);
    assertEquals(
      (await store.candidates.shownArtistPhotos(['owner', 'other']))
        .get('owner')?.id,
      owner.id,
    );
    assertEquals(
      (await store.candidates.shownArtistPhotos(['other'])).size,
      0,
    );
  });
});

Deno.test('shownArtistPhotos: accepted before suggested, and no picture suggested for two artists', async () => {
  await setup(async (store) => {
    const photo = async (
      entityId: string,
      imageHash: string,
      foundAtMs: number,
      state: 'open' | 'accepted' | 'rejected' = 'open',
    ) => {
      const [{ id }] = await store.candidates.addCandidates([
        input({ entityType: 'artist', entityId, imageHash, foundAtMs }),
      ]);
      if (state !== 'open') await store.candidates.setState(id, state);
      return id;
    };
    // Each of the two pictures belongs to one artist and is suggested to others.
    const expected = {
      accepted: await photo('accepted', 'one', 1, 'accepted'),
      first: await photo('first', 'two', 1),
      own: await photo('own', 'three', 1),
    };
    await photo('accepted', 'four', 9);
    await photo('blocked by a decision', 'one', 2);
    await photo('second', 'two', 0);
    await photo('rejected', 'five', 1, 'rejected');
    await rawSql(store).run(`UPDATE candidates SET confidence = 'strong'`);
    await store.candidates.addCandidates([
      input({ entityId: 'album', imageHash: 'three' }),
    ]);

    const ids = [
      ...Object.keys(expected),
      'blocked by a decision',
      'second',
      'rejected',
      'album',
      'unknown',
    ];
    const shown = await store.candidates.shownArtistPhotos(ids);
    assertEquals(
      Object.fromEntries([...shown].map(([id, photo]) => [id, photo.id])),
      expected,
    );
    for (const id of ids) {
      assertEquals(
        (await store.candidates.shownArtistPhotos([id])).get(id),
        shown.get(id),
      );
    }
    assertEquals((await store.candidates.shownArtistPhotos([])).size, 0);
  });
});

Deno.test('setState records decisions and clearing to open removes decision time', async () => {
  await setup(async (store) => {
    const [candidate] = await store.candidates.addCandidates([input()]);
    for (const state of ['accepted', 'rejected', 'edited', 'open'] as const) {
      await store.candidates.setState(candidate.id, state);
      const [row] = await store.candidates.candidatesFor('album', 'album');
      assertEquals(row.state, state);
      if (state === 'open') assertEquals(row.decidedAtMs, null);
      else assert(row.decidedAtMs! > 0);
    }
  });
});

const replaceAlbum = (store: Store, versions: LocalVersion[]) =>
  store.candidates.reconcileLocal('cover', 'album', [
    { id: 'album', versions },
  ]);

Deno.test('a stop ends the reconciliation of local versions after the part in progress', async () => {
  for (const [parts, kept] of [[3, 1], [1, 1]]) {
    await setup(async (store) => {
      const stop = new AbortController();
      const albums = Array.from({ length: parts * 500 }, (_, index) => ({
        id: `album-${index}`,
        // Read while its part is being written.
        get versions(): LocalVersion[] {
          stop.abort();
          return [{
            imageHash: `cover-${index}`,
            imageExt: 'jpg',
            libraryId: 'lib',
            origin: 'cover.jpg',
          }];
        },
      }));
      await assertRejects(
        () =>
          store.candidates.reconcileLocal(
            'cover',
            'album',
            albums,
            stop.signal,
          ),
        DOMException,
      );
      assertEquals(
        (await store.candidates.openLocal('cover', 'album')).size,
        kept * 500,
      );
    });
  }
});

Deno.test('reconcileLocal reconciles versions, refreshes origins and keeps decided and nonlocal proposals', async () => {
  await setup(async (store) => {
    const version = (imageHash: string): LocalVersion => ({
      imageHash,
      imageExt: 'jpg',
      libraryId: 'lib',
      origin: 'song-id',
    });
    await replaceAlbum(store, [
      version('one'),
      version('two'),
      version('one'),
    ]);
    let rows = await store.candidates.candidatesFor('album', 'album');
    assertEquals(rows.length, 2);
    assertEquals(rows.map((r) => [r.source, r.confidence]), [['local', null], [
      'local',
      null,
    ]]);
    await store.candidates.setState(rows[0].id, 'rejected');
    await store.candidates.addCandidates([input()]);
    await replaceAlbum(store, [version('one'), {
      ...version('two'),
      origin: 'Moved/cover.jpg',
    }, version('three')]);
    rows = await store.candidates.candidatesFor('album', 'album');
    assertEquals(rows.length, 4);
    assertEquals(
      rows.find((r) => r.imageHash === 'two')?.origin,
      'Moved/cover.jpg',
    );
    await replaceAlbum(store, []);
    assertEquals(
      (await store.candidates.candidatesFor('album', 'album')).map((
        r,
      ) => [r.imageHash, r.state]),
      [['one', 'rejected'], ['hash', 'open']],
    );
  });
});

Deno.test('candidate batch and local replacement roll back completely on invalid input', async () => {
  await setup(async (store) => {
    await assertRejects(() =>
      store.candidates.addCandidates([
        input(),
        input({ entityType: 'invalid' as 'album' }),
      ])
    );
    assertEquals(await store.candidates.candidatesFor('album', 'album'), []);
    await replaceAlbum(store, [input()]);
    await assertRejects(() =>
      replaceAlbum(store, [{
        ...input(),
        imageHash: 'bad',
        imageExt: null as unknown as string,
      }])
    );
    assertEquals(
      (await store.candidates.candidatesFor('album', 'album')).map((r) =>
        r.imageHash
      ),
      ['hash'],
    );
  });
});

Deno.test('candidates survive catalog rebuild and database reopen with decisions intact', async () => {
  await setup(async (store, dir) => {
    const [candidate] = await store.candidates.addCandidates([input()]);
    await store.candidates.setState(candidate.id, 'edited');
    await store.catalog.replaceCatalog({
      artists: [],
      albums: [],
      albumIdentities: [],
      albumEvents: [],
      files: [],
      events: [],
      retainedIds: [],
    });
    const before = await store.candidates.candidatesFor('album', 'album');
    await store.close();
    const reopened = await openStore(dir);
    try {
      assertEquals(
        await reopened.candidates.candidatesFor('album', 'album'),
        before,
      );
    } finally {
      await reopened.close();
    }
  });
});

for (const decision of ['reject', 'setState'] as const) {
  Deno.test(`${decision} and the look that follows from it are saved together or not at all`, async () => {
    await setup(async (store) => {
      const [candidate] = await store.candidates.addCandidates([
        input({ entityType: 'artist', entityId: 'artist', libraryId: null }),
      ]);
      await store.candidates.setState(candidate.id, 'accepted');
      await rawSql(store).run('ALTER TABLE lookup_looks RENAME TO away');
      await assertRejects(() =>
        store.candidates[decision](candidate.id, 'rejected')
      );
      assertEquals(
        (await store.candidates.byId(candidate.id))?.state,
        'accepted',
      );
    });
  });
}
