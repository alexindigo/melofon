import { assert, assertEquals, assertThrows } from '@std/assert';
import { HttpError } from '@pathfinder/pathfinder';
import {
  lyricsSelection,
  proposalFilters,
} from '../layers/melofon/proposals.ts';
import { candidateImagePath, writeCandidateImage } from '../src/images.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { createLookupRunner } from '../src/lookups/runner.ts';
import { lyricsCollectionHash } from '../src/lyrics.ts';
import { scanLibrary } from '../src/scan.ts';
import { rawSql } from '../src/store/testing.ts';
import type { CandidateInput } from '../src/store/candidates.ts';
import { createUnify } from '../src/unify.ts';
import { apiFixture, error, unixMs } from './helpers/api.ts';
import { tagged } from './helpers/tagged.ts';
import { eventually } from './helpers/lookup.ts';
import { lyricMp3 } from './helpers/lyrics.ts';

const path = '/api/v1/admin/proposals';
const noPublication = {
  state: 'none',
  error: null,
  attempts: 0,
  updatedAtMs: null,
};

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

Deno.test('API proposals: durable lyrics publication status, retry admission, and terminal invalidation', async () => {
  const f = await apiFixture();
  const fail = Promise.withResolvers<void>();
  let runner: Awaited<ReturnType<typeof createLookupRunner>> | undefined;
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
    const entries = [{
      language: 'eng',
      synced: false,
      lines: [{ text: 'Fixture' }],
    }];
    const [lyrics] = await f.store.candidates.addCandidates([input({
      entityType: 'song',
      entityId: song.id,
      kind: 'lyrics',
      libraryId: library.id,
      imageHash: await lyricsCollectionHash(entries),
      imageExt: 'lyrics',
      details: { lyrics: { entries } },
    })]);
    const { credential } = await f.login('bearer');
    const url = `${path}/${lyrics.id}`;
    const read = async () =>
      (await (await f.get(url, credential)).json()).proposal;
    const accept = () => f.json(`${url}/accept`, 'POST', {}, credential);
    assertEquals((await read()).publication, noPublication);
    const racing = await Promise.all([accept(), accept()]);
    assertEquals(racing.map(({ status }) => status).sort(), [200, 409]);
    const [receipt, conflict] = racing.sort((a, b) => a.status - b.status);
    await error(conflict, 409, 'publication_pending');
    const pending = (await receipt.json()).proposal.publication;
    assertEquals(pending.state, 'pending');
    assertEquals(pending.attempts, 0);
    unixMs(pending.updatedAtMs);
    assertEquals((await read()).publication, pending);

    const first = await f.store.lookups.claimNext('core.unify');
    assert(first);
    assertEquals((await read()).publication.attempts, 1);
    await error(await accept(), 409, 'publication_pending');
    await f.store.lookups.finish(first.id, {
      state: 'waiting',
      notBeforeMs: 0,
      error: 'fixture retry',
    });
    const scheduled = (await read()).publication;
    assertEquals([scheduled.state, scheduled.attempts, scheduled.error], [
      'pending',
      1,
      null,
    ]);
    assert(scheduled.updatedAtMs >= pending.updatedAtMs);
    await error(await accept(), 409, 'publication_pending');

    let invalidated = false;
    f.notify.subscribe((names, keys, audience) => {
      if (
        audience === 'admins' && names.includes('proposals') &&
        keys?.proposals?.includes(lyrics.id)
      ) invalidated = true;
    });
    let started = false;
    const unify = createUnify(f.store);
    runner = await createLookupRunner({
      store: f.store,
      state: f.state,
      dataDir: f.cfg.dataDir,
      notify: f.notify,
      async unify(job, signal) {
        if (job.id !== first.id) return await unify(job, signal);
        started = true;
        await fail.promise;
        throw new Error('private fixture failure');
      },
    });
    await f.state.set('lookups.maxAttempts', '2');
    await eventually(() => started);
    assertEquals((await read()).publication.attempts, 2);
    fail.resolve();
    await eventually(() => invalidated);
    const failed = await read();
    assertEquals(failed.state, 'open');
    assertEquals(failed.publication.state, 'failed');
    assertEquals(failed.publication.error.code, 'publication_failed');
    assertEquals(failed.publication.attempts, 2);
    assert(failed.publication.updatedAtMs >= scheduled.updatedAtMs);
    const retry = await accept();
    assertEquals(retry.status, 200, await retry.clone().text());
    assertEquals((await retry.json()).proposal.publication.state, 'pending');
    await eventually(async () => (await read()).publication.state === 'none');
    assertEquals((await read()).state, 'accepted');
    await f.store.lookups.purgeFinished(Date.now() + 1000);
    assertEquals((await read()).publication, noPublication);
  } finally {
    fail.resolve();
    await runner?.close();
    await f.close();
  }
});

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
      proposals: [{
        ...first,
        imageUrl: null,
        publication: noPublication,
        files: null,
        refusal: null,
        forecast: null,
      }],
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
    assertEquals(await detail.json(), {
      proposal: {
        ...second,
        imageUrl: null,
        publication: noPublication,
        files: null,
        refusal: null,
        forecast: null,
      },
    });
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

Deno.test('API proposals: a cover tells which songs kept their own picture and why', async () => {
  const f = await apiFixture();
  try {
    const root = `${f.dir}/music`;
    await Deno.mkdir(root);
    await tagged(`${root}/song.mp3`, { TIT2: 'Kept song', TALB: 'Album' });
    await createLibraries(f.store).add('Music', root);
    await scanLibrary(f.store);
    const [song] = await f.store.catalog.scanFilesSnapshot();
    const [cover] = await f.store.candidates.addCandidates([
      input({ entityId: song.albumId! }),
    ]);
    const { credential } = await f.login('bearer');
    const read = async () =>
      (await (await f.get(`${path}/${cover.id}`, credential)).json()).proposal;
    assertEquals((await read()).files, null);
    await f.store.saves.recordCover(cover.id, {
      changed: ['one', 'two'],
      refused: [{ songId: song.id, reason: 'ape_tag' }],
      waiting: ['three'],
    });
    assertEquals((await read()).files, {
      songCount: 4,
      changedCount: 2,
      refused: [{
        songId: song.id,
        title: 'Kept song',
        code: 'ape_tag',
        message: 'Its APE tag is damaged, or of a kind that cannot be saved.',
      }],
      waitingCount: 1,
    });
  } finally {
    await f.close();
  }
});

Deno.test('API proposals: a cover does not tell how far an earlier save got', async () => {
  const f = await apiFixture();
  try {
    const [cover] = await f.store.candidates.addCandidates([input()]);
    const { credential } = await f.login('bearer');
    const changed = async () =>
      (await (await f.get(`${path}/${cover.id}`, credential)).json()).proposal
        .files?.changedCount ?? null;
    // Every release gives each save its own job, but v0.5.9 knows no results.
    const savedBy = (job: string) =>
      rawSql(f.store).run(
        `UPDATE candidates SET publication_job_id = '${job}'
        WHERE id = '${cover.id}'`,
      );
    const result = { changed: ['one', 'two'], refused: [], waiting: ['three'] };
    await savedBy('first');
    await f.store.saves.recordCover(cover.id, result);
    assertEquals(await changed(), 2);
    await savedBy('second, on v0.5.9');
    assertEquals(await changed(), null);
    await f.store.saves.recordCover(cover.id, {
      ...result,
      changed: ['one', 'two', 'three'],
      waiting: [],
    });
    assertEquals(await changed(), 3);
    // v0.5.10 did not note the job.
    await rawSql(f.store).run(
      `UPDATE cover_results SET result = '${JSON.stringify(result)}'`,
    );
    assertEquals(await changed(), 2);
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
        ['GET', `${endpoint}/image`],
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

Deno.test('API proposals: serves a library candidate before and after accept or reject until cleanup', async () => {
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
    const bytes = await Deno.readFile(
      'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
    );
    const image = (await writeCandidateImage(library, bytes, 'jpeg'))!;
    const [cover] = await f.store.candidates.addCandidates([input({
      entityId: song.albumId!,
      libraryId: library.id,
      imageHash: image.hash,
      imageExt: image.ext,
    })]);
    const { credential } = await f.login('bearer');
    const url = `${path}/${cover.id}`;
    const imageUrl = `${url}/image`;
    const response = await f.get(imageUrl, credential);
    assertEquals(response.status, 200);
    assertEquals(await response.bytes(), bytes);
    const etag = `"${image.hash}"`;
    for (
      const [name, value] of Object.entries({
        'Content-Type': 'image/jpeg',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private, max-age=31536000, immutable',
        'Vary': 'Cookie, Authorization',
        'ETag': etag,
      })
    ) assertEquals(response.headers.get(name), value, name);
    const revalidated = await f.get(imageUrl, credential, {
      'If-None-Match': `"other", W/${etag}`,
    });
    assertEquals(revalidated.status, 304);
    assertEquals(revalidated.headers.get('etag'), etag);
    assertEquals(await revalidated.text(), '');
    const head = await f.request(imageUrl, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${credential}` },
    });
    assertEquals(head.status, 200);
    assertEquals(head.headers.get('etag'), etag);
    assertEquals(head.headers.get('content-length'), String(bytes.length));
    assertEquals(await head.text(), '');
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
      if (action === 'accept') {
        assertEquals(receipt.proposal.publication.state, 'pending');
        await error(
          await f.json(`${url}/accept`, 'POST', {}, credential),
          409,
          'publication_pending',
        );
      }
      unixMs(receipt.proposal.decidedAtMs);
      const { imageUrl: receiptImage, ...decided } = receipt.proposal;
      assertEquals(new URL(receiptImage, command.url).pathname, imageUrl);
      const detail = await f.get(url, credential);
      const { proposal: { imageUrl: detailImage, ...proposal } } = await detail
        .json();
      assertEquals(new URL(detailImage, detail.url).pathname, imageUrl);
      assertEquals(proposal, decided);
      const preview = await f.get(imageUrl, credential);
      assertEquals(preview.status, 200);
      assertEquals(await preview.bytes(), bytes);
      if (action === 'reject') {
        const job = await f.store.lookups.claimNext('core.unify');
        assert(job);
        await f.store.lookups.finish(job.id, { state: 'done' });
      }
    }
    assertEquals((await f.store.lookups.stats('core.unify')).done, 2);
    const batch = await f.json(
      `${path}/accept`,
      'POST',
      { ids: [cover.id] },
      credential,
    );
    assertEquals(batch.status, 200);
    const [{ proposal: accepted }] = (await batch.json()).results;
    const linkedImage = new URL(accepted.imageUrl, batch.url);
    const linked = await f.get(linkedImage.pathname, credential);
    assertEquals(linked.status, 200, linkedImage.href);
    assertEquals(await linked.bytes(), bytes);
    const batchJob = (await f.store.lookups.claimNext('core.unify'))!;
    await f.store.lookups.finish(batchJob.id, { state: 'done' });
    await f.store.candidates.reject(cover.id);
    const candidatePath = candidateImagePath(library, image.hash, image.ext);
    const lstat = Deno.lstat;
    try {
      // Fail the optional probe, not the bytes read during accept.
      Deno.lstat = async (input) => {
        if (input === candidatePath) throw new Error('Candidate lstat EIO');
        return await lstat(input);
      };
      const list = await f.get(path, credential);
      assertEquals(list.status, 200, await list.clone().text());
      const { proposals } = await list.json();
      assertEquals(
        proposals.map(({ id, imageUrl }: {
          id: string;
          imageUrl: string | null;
        }) => ({ id, imageUrl })),
        [{ id: cover.id, imageUrl: null }],
      );
      const detail = await f.get(url, credential);
      assertEquals(detail.status, 200);
      assertEquals((await detail.json()).proposal.imageUrl, null);
      for (const action of ['accept', 'reject']) {
        const receipt = await f.json(
          `${url}/${action}`,
          'POST',
          {},
          credential,
        );
        const body = await receipt.json();
        assertEquals(receipt.status, 200, JSON.stringify(body));
        assertEquals(body.proposal.imageUrl, null);
        assertEquals(body.proposal.state, `${action}ed`);
        assertEquals(
          (await f.store.candidates.byId(cover.id))?.state,
          body.proposal.state,
        );
      }
      await error(await f.get(imageUrl, credential), 500, 'internal_error');
    } finally {
      Deno.lstat = lstat;
    }
    await Deno.remove(candidatePath);
    await error(
      await f.get(imageUrl, credential, { 'If-None-Match': etag }),
      404,
      'not_found',
    );
    assertEquals(
      (await (await f.get(url, credential)).json()).proposal.imageUrl,
      null,
    );
  } finally {
    await f.close();
  }
});

Deno.test('API proposal images: lists an artist photo from the data directory but not unservable candidates', async () => {
  const f = await apiFixture();
  try {
    const bytes = await Deno.readFile(
      'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
    );
    const { hash, ext } =
      (await writeCandidateImage({ path: f.dir }, bytes, 'jpg'))!;
    // The stored extension and kind must be checked even when the bytes exist.
    await Deno.writeTextFile(
      candidateImagePath({ path: f.dir }, hash, 'svg'),
      '<svg/>',
    );
    const [artist, ...unavailable] = await f.store.candidates.addCandidates([
      input({ entityType: 'artist', imageHash: hash, imageExt: ext }),
      input({ kind: 'fields', imageHash: hash }),
      input({ kind: 'lyrics', imageHash: hash }),
      input({ imageHash: hash, imageExt: 'svg' }),
      input({
        entityId: 'missing library',
        imageHash: hash,
        libraryId: 'unknown',
      }),
      input({ imageHash: 'f'.repeat(64) }),
      input(),
    ]);
    const { credential } = await f.login('bearer');
    const list = await f.get(path, credential);
    const { proposals } = await list.json();
    assertEquals(proposals.length, 1 + unavailable.length);
    const proposed = proposals.find(({ id }: { id: string }) =>
      id === artist.id
    );
    assertEquals(typeof proposed.imageUrl, 'string');
    const imageUrl = new URL(proposed.imageUrl, list.url);
    assertEquals(imageUrl.pathname, `${path}/${artist.id}/image`);
    const preview = await f.get(imageUrl.pathname, credential);
    assertEquals(preview.status, 200);
    assertEquals(await preview.bytes(), bytes);
    for (const proposal of unavailable) {
      assertEquals(
        proposals.find(({ id }: { id: string }) => id === proposal.id).imageUrl,
        null,
      );
      await error(
        await f.get(`${path}/${proposal.id}/image`, credential),
        404,
        'not_found',
      );
    }
    await error(
      await f.get(`${path}/missing/image`, credential),
      404,
      'not_found',
    );
  } finally {
    await f.close();
  }
});
