import { assertEquals, assertThrows } from '@std/assert';
import { HttpError } from '@pathfinder/pathfinder';
import {
  lyricsSelection,
  proposalFilters,
} from '../layers/melofon/proposals.ts';
import { writeCandidateImage } from '../src/images.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { scanLibrary } from '../src/scan.ts';
import type { CandidateInput } from '../src/store/candidates.ts';
import { apiFixture, error, unixMs } from './helpers/api.ts';
import { lyricMp3 } from './helpers/lyrics.ts';

const path = '/api/v1/admin/proposals';

function input(changes: Partial<CandidateInput> = {}): CandidateInput {
  return {
    entityType: 'album',
    entityId: "artist's album",
    kind: 'cover',
    imageHash: 'sample',
    imageExt: 'jpg',
    libraryId: null,
    source: 'sample',
    confidence: null,
    origin: 'https://sample.invalid/cover.jpg',
    details: { evidence: 'sample' },
    foundAtMs: 1000,
    ...changes,
  };
}

Deno.test('proposal filters parse exact, case-sensitive names and preserve an opaque entity ID', () => {
  assertEquals(proposalFilters(new URLSearchParams()), {
    state: undefined,
    kind: undefined,
    entityType: undefined,
    entityId: undefined,
  });
  assertEquals(
    proposalFilters(
      new URLSearchParams({
        state: 'open',
        kind: 'cover',
        entityType: 'album',
        entityId: "artist's album",
      }),
    ),
    {
      state: 'open',
      kind: 'cover',
      entityType: 'album',
      entityId: "artist's album",
    },
  );
  assertThrows(
    () => proposalFilters(new URLSearchParams({ entityType: 'Album' })),
    HttpError,
  );
});

Deno.test('proposal lyrics selection allows omission and requires a nonempty set of safe indexes', () => {
  assertEquals(lyricsSelection({}), {});
  assertEquals(lyricsSelection({ lyricsEntries: [2, 0] }), {
    lyricsEntries: [2, 0],
  });
  for (const lyricsEntries of [[], [0, 0], [1.5], [2 ** 53], [-1], ['0'], {}]) {
    assertThrows(() => lyricsSelection({ lyricsEntries }), HttpError);
  }
});

Deno.test('API proposals: lists newest first with stable ties and totals independent of the page', async () => {
  const f = await apiFixture();
  try {
    const { credential } = await f.login('bearer');
    const [first, second, otherType, otherKind, otherId, rejected] = await f
      .store
      .candidates.addCandidates([
        input(),
        input({ imageHash: 'different' }),
        input({ entityType: 'artist', foundAtMs: 900 }),
        input({ kind: 'fields', foundAtMs: 2000 }),
        input({ entityId: 'other', foundAtMs: 700 }),
        input({ imageHash: 'rejected', foundAtMs: 500 }),
      ]);
    await f.store.candidates.setState(rejected.id, 'rejected');
    const all = await f.get(path, credential);
    assertEquals(all.status, 200);
    assertEquals(
      (await all.json()).proposals.map(({ id }: { id: string }) => id),
      [
        otherKind.id,
        second.id,
        first.id,
        otherType.id,
        otherId.id,
        rejected.id,
      ],
    );
    const filters = new URLSearchParams({
      state: 'open',
      kind: 'cover',
      entityType: 'album',
      entityId: first.entityId,
      offset: '1',
      limit: '1',
    });
    const filtered = await f.get(`${path}?${filters}`, credential);
    assertEquals(filtered.status, 200);
    assertEquals(filtered.headers.get('cache-control'), 'private, no-store');
    assertEquals(await filtered.json(), {
      proposals: [first],
      offset: 1,
      limit: 1,
      total: 2,
    });
    filters.set('offset', '30');
    assertEquals(await (await f.get(`${path}?${filters}`, credential)).json(), {
      proposals: [],
      offset: 30,
      limit: 1,
      total: 2,
    });
    const detail = await f.get(`${path}/${second.id}`, credential);
    assertEquals(detail.status, 200);
    assertEquals(await detail.json(), { proposal: second });
    for (
      const [query, field] of [
        ['state=Open', 'state'],
        ['state=open&state=accepted', 'state'],
        ['kind=audio', 'kind'],
        ['entityType=playlist', 'entityType'],
        ['entityId=', 'entityId'],
        ['limit=0', 'limit'],
        ['offset=-1', 'offset'],
      ]
    ) {
      await error(
        await f.get(`${path}?${query}`, credential),
        400,
        'invalid_field',
        field,
      );
    }
    await error(
      await f.get(`${path}?sort=kind`, credential),
      400,
      'unknown_field',
      'sort',
    );
    await error(
      await f.get(`${path}/${second.id}?kind=cover`, credential),
      400,
      'unknown_field',
      'kind',
    );
  } finally {
    await f.close();
  }
});

Deno.test('API proposals: all endpoints require admin.plugins and reject unknown IDs and fields', async () => {
  const f = await apiFixture();
  try {
    const [proposal] = await f.store.candidates.addCandidates([input()]);
    const endpoint = `${path}/${proposal.id}`;
    await f.auth.users.create(f.admin.id, {
      username: 'reader',
      password: 'password-reader',
      role: 'user',
    });
    const reader = await f.login('bearer', 'reader', 'password-reader');
    const admin = await f.login('bearer');
    assertEquals(admin.body.me.rights.includes('admin.plugins'), true);
    for (
      const [method, url] of [
        ['GET', path],
        ['GET', endpoint],
        ['POST', `${endpoint}/accept`],
        ['POST', `${endpoint}/reject`],
      ]
    ) {
      const request = (credential?: string) =>
        method === 'GET'
          ? f.get(url, credential)
          : f.json(url, method, {}, credential);
      await error(await request(), 401, 'unauthenticated');
      await error(
        await request(reader.credential),
        403,
        'forbidden',
      );
    }
    await error(
      await f.get(`${path}/missing`, admin.credential),
      404,
      'not_found',
    );
    for (const action of ['accept', 'reject']) {
      await error(
        await f.json(`${path}/missing/${action}`, 'POST', {}, admin.credential),
        404,
        'not_found',
      );
      await error(
        await f.json(
          `${endpoint}/${action}`,
          'POST',
          { extra: true },
          admin.credential,
        ),
        400,
        'unknown_field',
        'extra',
      );
    }
    await error(
      await f.json(
        `${endpoint}/accept`,
        'POST',
        { lyricsEntries: [0] },
        admin.credential,
      ),
      400,
      'invalid_field',
      'lyricsEntries',
    );
    assertEquals(await f.store.candidates.byId(proposal.id), proposal);
  } finally {
    await f.close();
  }
});

Deno.test('API proposals: accepts and rejects covers with an empty body or JSON object', async () => {
  const f = await apiFixture();
  try {
    const root = `${f.dir}/music`;
    await Deno.mkdir(root);
    await lyricMp3(`${root}/song.mp3`);
    const library = await createLibraries(f.store).add('Music', root);
    await scanLibrary(f.store);
    const [song] = await createLibrary(f.store).listSongs({
      offset: 0,
      size: 1,
    });
    const image = await writeCandidateImage(
      library,
      await Deno.readFile(
        'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
      ),
      'jpeg',
    );
    const [cover] = await f.store.candidates.addCandidates([input({
      entityId: song.albumId!,
      libraryId: library.id,
      imageHash: image!.hash,
      imageExt: image!.ext,
    })]);
    const { credential } = await f.login('bearer');
    const url = `${path}/${cover.id}`;
    for (const action of ['accept', 'reject', 'accept', 'reject']) {
      const command = action === 'accept'
        ? await f.request(`${url}/${action}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${credential}` },
        })
        : await f.json(`${url}/${action}`, 'POST', {}, credential);
      assertEquals(command.status, 200, await command.clone().text());
      const receipt = await command.json();
      assertEquals(receipt.proposal.id, cover.id);
      assertEquals(receipt.proposal.state, `${action}ed`);
      unixMs(receipt.proposal.decidedAtMs);
      assertEquals(await (await f.get(url, credential)).json(), receipt);
    }
    assertEquals((await f.store.lookups.stats('core.unify')).waiting, 1);
  } finally {
    await f.close();
  }
});
