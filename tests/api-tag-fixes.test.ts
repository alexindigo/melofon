import { tagStructures } from './helpers/old-tags.ts';
import { assert, assertEquals, assertRejects } from '@std/assert';
import { TagLib } from 'taglib-wasm';
import { parseFile } from 'music-metadata';
import { Buffer } from 'node:buffer';
import { apiFixture, error } from './helpers/api.ts';
import { eventually } from './helpers/lookup.ts';
import { textFixture } from './helpers/text-tags.ts';
import { tagged } from './helpers/tagged.ts';
import { createLibraries } from '../src/libraries.ts';
import { createScan, type ScanService } from '../src/scan.ts';
import { createLookupRunner } from '../src/lookups/runner.ts';
import { createMedia } from '../src/media.ts';
import { readTextTags, unchangedTagFacts, writeTags } from '../src/tags.ts';
import { fieldFixHash } from '../src/cleanup.ts';
import type { FieldFixes, TextTags } from '../src/cleanup-rules.ts';
import { writeCandidateImage } from '../src/images.ts';
import { createPlaylists } from '../src/playlists.ts';
import { createLibrary } from '../src/library.ts';
import { createUnify } from '../src/unify.ts';
import { queueClock } from './helpers/queue-clock.ts';

const base = '/api/v1/admin/proposals';
type Fixture = Awaited<ReturnType<typeof apiFixture>>;

async function fixture(storeDir?: string) {
  let scan!: ScanService;
  const f = await apiFixture({
    storeDir,
    services({ store, state, notify }) {
      scan = createScan(store, undefined, { state, notify });
      return Promise.resolve({
        scan,
        playlists: createPlaylists(store, notify),
        library: createLibrary(store),
      });
    },
  });
  return { f, scan };
}

function start(f: Fixture, scan: ScanService) {
  return createLookupRunner({
    store: f.store,
    state: f.state,
    dataDir: f.cfg.dataDir,
    notify: f.notify,
    builtin: `${f.dir}/no-plugins`,
    ...{ scan },
  });
}

async function proposal(f: Fixture, path: string, after: Partial<TextTags>) {
  const song = (await f.store.catalog.scanFilesSnapshot()).find((s) =>
    s.path === path
  )!;
  const before = await readTextTags(path);
  const fields = Object.fromEntries(
    Object.entries(after).map(([key, value]) => [
      key,
      {
        before: before[key as keyof TextTags],
        after: value,
        reason: 'transport_characters',
      },
    ]),
  ) as FieldFixes;
  const [candidate] = await f.store.candidates.addCandidates([{
    entityType: 'song',
    entityId: song.id,
    libraryId: song.libraryId!,
    kind: 'fields',
    source: 'fixture',
    confidence: 'medium',
    origin: song.id,
    imageHash: await fieldFixHash(fields),
    imageExt: 'fields',
    details: { ruleVersion: 1, fields }, // Deliberately no suggestion-time file hash.
  }]);
  return { candidate, song, before };
}

async function settled(f: Fixture, id: string) {
  await eventually(async () =>
    (await f.store.candidates.proposal(id))!.publication.state !== 'pending'
  );
  const result = (await f.store.candidates.proposal(id))!;
  assertEquals(
    result.publication.state,
    'none',
    JSON.stringify(result.publication),
  );
  return result;
}

async function json(response: Response) {
  assertEquals(response.status, 200, await response.clone().text());
  return await response.json();
}

for (
  const format of [
    'mp3',
    'mp3-v23',
    'mp3-v1',
    'mp3-dual',
    'flac',
    'm4a',
    'ogg',
    'opus',
  ]
) {
  Deno.test(`API tag fixes ${format}: file, catalog, album identity, personal data and exact undo`, async () => {
    const { f, scan } = await fixture();
    let runner: Awaited<ReturnType<typeof start>> | undefined;
    try {
      const root = `${f.dir}/music`;
      const path = `${root}/Album/song.${
        format.startsWith('mp3') ? 'mp3' : format
      }`;
      await textFixture(path, format, true);
      await createLibraries(f.store).add('Fixture', root);
      await scan.run();
      const text: Partial<TextTags> = {
        title: ['Fixed title'],
        album: ['Fixed album'],
        artists: ['Artist', 'Guest'],
        albumArtists: ['Album Artist', 'Guest'],
        genre: null,
      };
      const { candidate, song, before } = await proposal(f, path, text);
      const meta = await parseFile(path);
      const afp = await createMedia().fingerprint(path);
      const { credential } = await f.login('bearer');
      for (const endpoint of [`/songs/${song.id}`, `/albums/${song.albumId}`]) {
        await json(
          await f.json(`/api/v1${endpoint}/star`, 'PUT', {}, credential),
        );
        await json(
          await f.json(
            `/api/v1${endpoint}/rating`,
            'PUT',
            { rating: 4 },
            credential,
          ),
        );
      }
      await f.store.listens.record('admin', song.id, { source: 'fixture' });
      const playlistResponse = await f.json('/api/v1/playlists', 'POST', {
        name: 'Keep me',
        songIds: [song.id],
      }, credential);
      assertEquals(playlistResponse.status, 201);
      const { playlist } = await playlistResponse.json();
      const facts = await f.store.listens.facts('admin', {
        songs: [song.id],
        albums: [song.albumId!],
      });
      const personalBefore = await f.store.annotations.current(f.admin.id, [
        song.id,
        song.albumId!,
      ]);
      const accept = await json(
        await f.json(`${base}/${candidate.id}/accept`, 'POST', {}, credential),
      );
      assertEquals(accept.proposal.state, 'open');
      assertEquals(accept.proposal.publication.state, 'pending');
      runner = await start(f, scan);
      assertEquals((await settled(f, candidate.id)).state, 'accepted');
      await eventually(async () =>
        (await f.store.catalog.getSong(song.id))?.title === 'Fixed title'
      );
      const wire = await json(
        await f.get(`/api/v1/songs/${song.id}`, credential),
      );
      assertEquals(wire.song.title, 'Fixed title');
      assertEquals(
        (await f.store.catalog.getSong(song.id))!.albumId,
        song.albumId,
      );
      assertEquals(
        (await f.store.catalog.getAlbum(song.albumId!))!.album.name,
        'Fixed album',
      );
      const after = await readTextTags(path);
      for (const field of Object.keys(text) as (keyof TextTags)[]) {
        assertEquals(after[field], text[field]);
      }
      assertEquals(await createMedia().fingerprint(path), afp);
      assertEquals(
        unchangedTagFacts(await parseFile(path), { text }),
        unchangedTagFacts(meta, { text }),
      );
      // Undo checks selected values, not the whole file since acceptance.
      await writeTags(path, {
        lyrics: { text: 'Later unrelated lyrics', lang: 'eng' },
      });
      const later = await parseFile(path);
      await json(
        await f.json(`${base}/${candidate.id}/revert`, 'POST', {}, credential),
      );
      assertEquals((await settled(f, candidate.id)).state, 'rejected');
      await eventually(async () =>
        (await f.store.catalog.getSong(song.id))?.title !== 'Fixed title'
      );
      assertEquals(await readTextTags(path), before);
      assertEquals(
        unchangedTagFacts(await parseFile(path), { text }),
        unchangedTagFacts(later, { text }),
      );
      assertEquals(await createMedia().fingerprint(path), afp);
      assertEquals(
        (await f.store.catalog.getSong(song.id))!.albumId,
        song.albumId,
      );
      assertEquals(
        await f.store.listens.facts('admin', {
          songs: [song.id],
          albums: [song.albumId!],
        }),
        facts,
      );
      assertEquals(
        await f.store.annotations.current(f.admin.id, [song.id, song.albumId!]),
        personalBefore,
      );
      const members = await json(
        await f.get(`/api/v1/playlists/${playlist.id}/songs`, credential),
      );
      assertEquals(members.songs.map((s: { id: string }) => s.id), [song.id]);
    } finally {
      await runner?.close();
      await scan.close();
      await f.close();
    }
  });
}

Deno.test('API tag fixes: subset validation, read-only/stale refusal and independent batch results', async () => {
  const { f, scan } = await fixture();
  let runner: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const root = `${f.dir}/music`;
    const path = `${root}/song.mp3`;
    await textFixture(path, 'mp3');
    await createLibraries(f.store).add('Fixture', root);
    await scan.run();
    const { candidate, before } = await proposal(f, path, {
      title: ['Fixed'],
      album: ['Fixed album'],
    });
    const { credential } = await f.login('bearer');
    for (const fields of [[], ['title', 'title'], ['missing'], [0]]) {
      await error(
        await f.json(
          `${base}/${candidate.id}/accept`,
          'POST',
          { fields },
          credential,
        ),
        400,
        'invalid_field',
        'fields',
      );
    }
    await writeTags(path, {
      text: { title: ['External title before accept'] },
    });
    await error(
      await f.json(`${base}/${candidate.id}/accept`, 'POST', {}, credential),
      409,
      'proposal_changed',
    );
    await writeTags(path, { text: { title: before.title } });
    await Deno.chmod(path, 0o444);
    await error(
      await f.json(`${base}/${candidate.id}/accept`, 'POST', {}, credential),
      409,
      'library_read_only',
    );
    await Deno.chmod(path, 0o644);
    assertEquals((await f.store.lookups.stats('core.unify')).waiting, 0);
    await writeTags(path, { text: { album: ['External album'] } });
    // The unselected changed album does not invalidate a selected title.
    await json(
      await f.json(`${base}/${candidate.id}/accept`, 'POST', {
        fields: ['title'],
      }, credential),
    );
    runner = await start(f, scan);
    await settled(f, candidate.id);
    assertEquals((await readTextTags(path)).album, ['External album']);
    await writeTags(path, { text: { title: ['External title'] } });
    await error(
      await f.json(`${base}/${candidate.id}/revert`, 'POST', {}, credential),
      409,
      'proposal_changed',
    );
    const secondPath = `${root}/second.mp3`;
    await textFixture(secondPath, 'mp3');
    await scan.request({ mode: 'full' });
    await eventually(async () =>
      (await f.store.catalog.scanFilesSnapshot()).some((s) =>
        s.path === secondPath
      )
    );
    const second = await proposal(f, secondPath, { title: ['Batch title'] });
    const batch = await json(
      await f.json(`${base}/accept`, 'POST', {
        ids: ['missing', second.candidate.id, candidate.id],
      }, credential),
    );
    assertEquals(
      batch.results.map((r: { error: { code: string } | null }) =>
        r.error?.code ?? null
      ),
      ['not_found', null, 'proposal_changed'],
    );
    await settled(f, second.candidate.id);
    assertEquals((await readTextTags(secondPath)).title, ['Batch title']);
    assertEquals((await readTextTags(path)).artists, before.artists);
    for (const ids of [[], Array(201).fill('missing')]) {
      await error(
        await f.json(`${base}/accept`, 'POST', { ids }, credential),
        400,
        'invalid_field',
        'ids',
      );
    }
  } finally {
    await runner?.close();
    await scan.close();
    await f.close();
  }
});

for (const first of ['cover', 'title']) {
  Deno.test(`API tag fixes: open cover and title proposals compose, ${first} first`, async () => {
    const { f, scan } = await fixture();
    let runner: Awaited<ReturnType<typeof start>> | undefined;
    try {
      const root = `${f.dir}/music`;
      const path = `${root}/song.mp3`;
      await Deno.mkdir(root);
      await tagged(path, {
        TIT2: 'Artist - Song',
        TPE1: 'Artist',
        TALB: 'Album',
      });
      const library = await createLibraries(f.store).add('Fixture', root);
      await scan.run();
      const [song] = await f.store.catalog.scanFilesSnapshot();
      const [title] = await f.store.candidates.candidatesFor('song', song.id);
      const bytes = new Uint8Array(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          'base64',
        ),
      );
      const ref = (await writeCandidateImage(library, bytes, 'png'))!;
      const [cover] = await f.store.candidates.addCandidates([{
        entityType: 'album',
        entityId: song.albumId!,
        libraryId: library.id,
        kind: 'cover',
        source: 'fixture',
        confidence: 'medium',
        imageHash: ref.hash,
        imageExt: ref.ext,
        origin: 'fixture',
      }]);
      const { credential } = await f.login('bearer');
      runner = await start(f, scan);
      const order = first === 'cover' ? [cover, title] : [title, cover];
      for (const candidate of order) {
        assertEquals(
          (await f.store.candidates.byId(candidate.id))!.state,
          'open',
        );
        await json(
          await f.json(
            `${base}/${candidate.id}/accept`,
            'POST',
            {},
            credential,
          ),
        );
        await settled(f, candidate.id);
        await scan.run({ mode: 'quick' });
      }
      assertEquals((await readTextTags(path)).title, ['Song']);
      assertEquals((await parseFile(path)).common.picture?.map((p) => p.data), [
        bytes,
      ]);
    } finally {
      await runner?.close();
      await scan.close();
      await f.close();
    }
  });
}

Deno.test('API tag fixes: queued accept and undo survive restarts, moves and an unrelated comment', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'tag-fixes-restart-' });
  const data = `${dir}/data`;
  const root = `${dir}/music`;
  let current: Awaited<ReturnType<typeof fixture>> | undefined;
  let runner: Awaited<ReturnType<typeof start>> | undefined;
  async function close() {
    await runner?.close();
    runner = undefined;
    await current?.scan.close();
    await current?.f.close();
    current = undefined;
  }
  try {
    await Deno.mkdir(data);
    current = await fixture(data);
    const path = `${root}/Album/song.mp3`;
    await textFixture(path, 'mp3-v1');
    await createLibraries(current.f.store).add('Fixture', root);
    await current.scan.run();
    const { candidate, song, before } = await proposal(current.f, path, {
      title: ['Restart title'],
      album: ['Restart album'],
      albumArtists: ['A', 'B'],
    });
    const credential = (await current.f.login('bearer')).credential;
    await json(
      await current.f.json(
        `${base}/${candidate.id}/accept`,
        'POST',
        {},
        credential,
      ),
    );
    await close(); // No runner has claimed the durable job.
    const moved = `${root}/Moved/song.mp3`;
    await Deno.mkdir(`${root}/Moved`);
    await Deno.rename(path, moved);
    current = await fixture(data);
    await current.scan.run();
    assertEquals((await current.f.store.catalog.getSong(song.id))!.path, moved);
    runner = await start(current.f, current.scan);
    await settled(current.f, candidate.id);
    await eventually(async () =>
      (await current!.f.store.catalog.getSong(song.id))!.title ===
        'Restart title'
    );
    await current.f.store.lookups.purgeFinished(Date.now() + 1000);
    await close();
    const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
    {
      using file = await lib.open(moved);
      file.setProperty('comment', 'Later unrelated comment');
      await file.saveToFile(moved);
    }
    const later = await parseFile(moved);
    current = await fixture(data);
    await current.scan.run();
    const nextCredential = (await current.f.login('bearer')).credential;
    await json(
      await current.f.json(
        `${base}/${candidate.id}/revert`,
        'POST',
        {},
        nextCredential,
      ),
    );
    await close(); // Revert is also a durable job, not an in-memory callback.
    current = await fixture(data);
    await current.scan.run();
    runner = await start(current.f, current.scan);
    assertEquals((await settled(current.f, candidate.id)).state, 'rejected');
    await eventually(async () =>
      (await current!.f.store.catalog.getSong(song.id))!.title !==
        'Restart title'
    );
    assertEquals(await readTextTags(moved), before);
    const text = { title: null, album: null, albumArtists: null };
    assertEquals(
      unchangedTagFacts(await parseFile(moved), { text }),
      unchangedTagFacts(later, { text }),
    );
  } finally {
    await close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('API tag fixes: M4A restores empty and mixed values; an unsupported before cannot queue', async () => {
  const { f, scan } = await fixture();
  let runner: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const root = `${f.dir}/music`;
    const path = `${root}/song.m4a`;
    await textFixture(path, 'm4a');
    const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
    {
      using file = await lib.open(path);
      file.setProperties({
        ...file.properties(),
        title: [''],
        artist: [' A ', '', 'B'],
      });
      await file.saveToFile(path);
    }
    await createLibraries(f.store).add('Fixture', root);
    await scan.run();
    const { candidate, before } = await proposal(f, path, {
      title: ['Filled'],
      artists: ['A', '', 'B'],
    });
    const { credential } = await f.login('bearer');
    await json(
      await f.json(`${base}/${candidate.id}/accept`, 'POST', {}, credential),
    );
    runner = await start(f, scan);
    await settled(f, candidate.id);
    await json(
      await f.json(`${base}/${candidate.id}/revert`, 'POST', {}, credential),
    );
    await settled(f, candidate.id);
    assertEquals(await readTextTags(path), before);
    const mp3 = `${root}/empty.mp3`;
    await tagged(mp3, { TIT2: '' });
    await scan.request({ mode: 'full' });
    await eventually(async () =>
      (await f.store.catalog.scanFilesSnapshot()).some((s) => s.path === mp3)
    );
    const empty = await proposal(f, mp3, { title: ['Filled'] });
    await error(
      await f.json(
        `${base}/${empty.candidate.id}/accept`,
        'POST',
        {},
        credential,
      ),
      409,
      'proposal_changed',
    );
    assertEquals(
      (await f.store.candidates.proposal(empty.candidate.id))!.publication
        .state,
      'none',
    );
  } finally {
    await runner?.close();
    await scan.close();
    await f.close();
  }
});

Deno.test('API tag fixes: a lost unrelated tag reports a clear failed publication without changing bytes', async () => {
  const { f, scan } = await fixture();
  let runner: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const root = `${f.dir}/music`;
    const path = `${root}/song.mp3`;
    await Deno.mkdir(root);
    await Deno.writeFile(
      path,
      (await tagStructures())['two ID3v2 tags'].bytes,
    );
    await createLibraries(f.store).add('Fixture', root);
    await scan.run();
    const [song] = await f.store.catalog.scanFilesSnapshot();
    const [candidate] = await f.store.candidates.candidatesFor('song', song.id);
    const before = await Deno.readFile(path);
    const { credential } = await f.login('bearer');
    await json(
      await f.json(`${base}/${candidate.id}/accept`, 'POST', {}, credential),
    );
    runner = await start(f, scan);
    await eventually(async () =>
      (await f.store.candidates.proposal(candidate.id))!.publication.state ===
        'failed'
    );
    const { proposal: failed } = await json(
      await f.get(`${base}/${candidate.id}`, credential),
    );
    assertEquals(failed.state, 'open');
    assertEquals(failed.publication.error.code, 'publication_failed');
    assert(failed.publication.error.message.includes('a second tag'));
    // Another attempt gives the same answer, so nobody waits for the retries.
    assertEquals(failed.publication.attempts, 1);
    assertEquals(await Deno.readFile(path), before);
  } finally {
    await runner?.close();
    await scan.close();
    await f.close();
  }
});

for (const failure of ['before_swap', 'after_swap']) {
  Deno.test(`API tag fixes: durable recovery from ${failure} failure without partial or repeated writes`, async () => {
    const { f, scan } = await fixture();
    let runner: Awaited<ReturnType<typeof start>> | undefined;
    const finish = f.store.candidates.finishFieldPublication;
    try {
      const root = `${f.dir}/music`;
      const path = `${root}/song.mp3`;
      await textFixture(path, 'mp3');
      await createLibraries(f.store).add('Fixture', root);
      await scan.run();
      const { candidate } = await proposal(f, path, { title: ['Recovered'] });
      const { credential } = await f.login('bearer');
      const accept = () =>
        f.json(`${base}/${candidate.id}/accept`, 'POST', {}, credential);
      await f.state.set('lookups.maxAttempts', '1');
      const original = await Deno.readFile(path);
      await json(await accept());
      await error(await accept(), 409, 'publication_pending');
      await error(
        await f.json(`${base}/${candidate.id}/reject`, 'POST', {}, credential),
        409,
        'publication_pending',
      );
      if (failure === 'after_swap') {
        f.store.candidates.finishFieldPublication = () =>
          Promise.reject(new Error('injected finish failure after swap'));
      }
      const unify = createUnify(f.store, {
        scan,
        writeTags: (path, change, signal) =>
          writeTags(path, {
            ...change,
            async beforePublish(hash) {
              await change.beforePublish?.(hash);
              if (failure === 'before_swap') {
                throw new Error('injected before swap');
              }
            },
          }, signal),
      });
      runner = await createLookupRunner({
        store: f.store,
        state: f.state,
        dataDir: f.cfg.dataDir,
        builtin: `${f.dir}/no-plugins`,
        unify,
      });
      await eventually(async () =>
        (await f.store.candidates.proposal(candidate.id))!.publication.state ===
          'failed'
      );
      const failedBytes = await Deno.readFile(path);
      if (failure === 'before_swap') assertEquals(failedBytes, original);
      else assertEquals((await readTextTags(path)).title, ['Recovered']);
      await runner.close();
      runner = undefined;
      f.store.candidates.finishFieldPublication = finish;
      await json(await accept());
      runner = await start(f, scan);
      assertEquals((await settled(f, candidate.id)).state, 'accepted');
      assertEquals((await readTextTags(path)).title, ['Recovered']);
      if (failure === 'after_swap') {
        assertEquals(await Deno.readFile(path), failedBytes);
      }
    } finally {
      f.store.candidates.finishFieldPublication = finish;
      await runner?.close();
      await scan.close();
      await f.close();
    }
  });
}

Deno.test('API tag fixes: new routes enforce admin, origin and strict request fields', async () => {
  const { f, scan } = await fixture();
  try {
    await f.auth.users.create(f.admin.id, {
      username: 'reader',
      password: 'password-reader',
      role: 'user',
    });
    const reader =
      (await f.login('bearer', 'reader', 'password-reader')).credential;
    const admin = (await f.login('bearer')).credential;
    for (
      const [url, body] of [
        [`${base}/accept`, { ids: ['missing'] }],
        [`${base}/missing/revert`, {}],
      ] as const
    ) {
      await error(await f.json(url, 'POST', body), 401, 'unauthenticated');
      await error(await f.json(url, 'POST', body, reader), 403, 'forbidden');
      await error(
        await f.json(url, 'POST', body, admin, 'http://other.invalid'),
        403,
        'origin',
      );
      await error(
        await f.json(url, 'POST', { ...body, extra: true }, admin),
        400,
        'unknown_field',
        'extra',
      );
    }
  } finally {
    await scan.close();
    await f.close();
  }
});

Deno.test('API tag fixes: publication stays pending through its scan-request receipt', async () => {
  const { f, scan } = await fixture();
  const gate = Promise.withResolvers<void>();
  let requested = false;
  let runner: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const root = `${f.dir}/music`;
    const path = `${root}/song.mp3`;
    await textFixture(path, 'mp3');
    await createLibraries(f.store).add('Fixture', root);
    await scan.run();
    const { candidate } = await proposal(f, path, { title: ['Published'] });
    const { credential } = await f.login('bearer');
    await json(
      await f.json(`${base}/${candidate.id}/accept`, 'POST', {}, credential),
    );
    runner = await createLookupRunner({
      store: f.store,
      state: f.state,
      dataDir: f.cfg.dataDir,
      builtin: `${f.dir}/no-plugins`,
      scan: {
        request() {
          requested = true;
          return gate.promise;
        },
      },
    });
    await eventually(() => requested);
    assertEquals(
      (await f.store.candidates.byId(candidate.id))!.state,
      'accepted',
    );
    for (const action of ['accept', 'revert']) {
      await error(
        await f.json(
          `${base}/${candidate.id}/${action}`,
          'POST',
          {},
          credential,
        ),
        409,
        'publication_pending',
      );
    }
    gate.resolve();
    await settled(f, candidate.id);
  } finally {
    gate.resolve();
    await runner?.close();
    await scan.close();
    await f.close();
  }
});

/** A real suggestion whose one publication attempt fails right before or right
 * after the file is replaced. */
async function lateFailure(when: 'before_swap' | 'after_swap') {
  const { f, scan } = await fixture();
  const root = `${f.dir}/music`;
  const path = `${root}/song.mp3`;
  await Deno.mkdir(root);
  await tagged(path, { TIT2: 'Artist - Song', TPE1: 'Artist', TALB: 'Album' });
  await createLibraries(f.store).add('Fixture', root);
  await scan.run();
  const [song] = await f.store.catalog.scanFilesSnapshot();
  const [fix] = await f.store.candidates.candidatesFor('song', song.id);
  const { credential } = await f.login('bearer');
  await f.state.set('lookups.maxAttempts', '1');
  const finish = f.store.candidates.finishFieldPublication;
  if (when === 'after_swap') {
    f.store.candidates.finishFieldPublication = () =>
      Promise.reject(new Error('injected failure after the swap'));
  }
  let runner = await createLookupRunner({
    store: f.store,
    state: f.state,
    dataDir: f.cfg.dataDir,
    builtin: `${f.dir}/no-plugins`,
    unify: createUnify(f.store, {
      scan,
      writeTags: (path, change, signal) =>
        writeTags(path, {
          ...change,
          async beforePublish(hash) {
            await change.beforePublish?.(hash);
            if (when === 'before_swap') throw new Error('injected before swap');
          },
        }, signal),
    }),
  });
  const post = (route: string) =>
    f.json(`${base}/${fix.id}/${route}`, 'POST', {}, credential);
  const read = async () => (await f.store.candidates.proposal(fix.id))!;
  await json(await post('accept'));
  await eventually(async () => (await read()).publication.state === 'failed');
  await runner.close();
  f.store.candidates.finishFieldPublication = finish;
  runner = await start(f, scan);
  assertEquals((await read()).state, 'open');
  assertEquals((await readTextTags(path)).title, [
    when === 'after_swap' ? 'Song' : 'Artist - Song',
  ]);
  return {
    f,
    scan,
    root,
    path,
    fix,
    post,
    read,
    async title() {
      return (await readTextTags(path)).title;
    },
    async undo() {
      await json(await post('revert'));
      assertEquals((await settled(f, fix.id)).state, 'rejected');
      assertEquals((await readTextTags(path)).title, ['Artist - Song']);
    },
    async close() {
      await runner.close();
      await scan.close();
      await f.close();
    },
  };
}

for (const mode of ['full', 'quick'] as const) {
  Deno.test(`API tag fixes: a ${mode} scan after a late failure keeps the way back`, async () => {
    const late = await lateFailure('after_swap');
    try {
      await late.scan.run({ mode });
      const settledFix = await late.read();
      assertEquals(settledFix.state, 'accepted');
      assertEquals(settledFix.publication.state, 'none');
      await late.undo();
    } finally {
      await late.close();
    }
  });
}

Deno.test('API tag fixes: another edit of the replaced file does not cost the way back', async () => {
  const late = await lateFailure('after_swap');
  try {
    await writeTags(late.path, { lyrics: { text: 'Later words' } });
    await late.scan.run();
    assertEquals((await late.read()).state, 'accepted');
    await late.undo();
  } finally {
    await late.close();
  }
});

Deno.test('API tag fixes: a replaced file refuses the dismissal and offers Undo', async () => {
  const late = await lateFailure('after_swap');
  try {
    await error(await late.post('reject'), 409, 'proposal_applied');
    const fix = await late.read();
    assertEquals([fix.state, fix.publication.state], ['accepted', 'none']);
    assertEquals(await late.title(), ['Song']);
    await late.undo();
  } finally {
    await late.close();
  }
});

Deno.test('API tag fixes: Undo works directly after a late failure', async () => {
  const late = await lateFailure('after_swap');
  try {
    await late.undo();
  } finally {
    await late.close();
  }
});

Deno.test('API tag fixes: after a failure before the swap a fix is an ordinary one again', async () => {
  const late = await lateFailure('before_swap');
  try {
    await late.scan.run();
    const open = await late.read();
    assertEquals([open.state, open.publication.state], ['open', 'failed']);
    await json(await late.post('reject'));
    assertEquals((await late.read()).state, 'rejected');
    assertEquals(await late.title(), ['Artist - Song']);
    await late.scan.run();
    assertEquals(
      (await late.f.store.candidates.candidatesFor('song', late.fix.entityId))
        .length,
      1,
    );
  } finally {
    await late.close();
  }
});

Deno.test('API tag fixes: an unreadable or missing file keeps an unsettled fix', async () => {
  const late = await lateFailure('after_swap');
  const away = `${late.f.dir}/away.mp3`;
  try {
    await Deno.rename(late.path, away);
    await error(await late.post('reject'), 409, 'library_unavailable');
    assertEquals((await late.read()).state, 'open');
    await late.scan.run(); // The song leaves the catalog, its fix does not.
    assertEquals((await late.read()).state, 'open');
    await Deno.rename(away, late.path);
    await late.scan.run();
    assertEquals((await late.read()).state, 'accepted');
    await late.undo();
  } finally {
    await late.close();
  }
});

Deno.test('API tag fixes: a fix whose tags were edited again is kept by scans, and can be dismissed', async () => {
  const late = await lateFailure('after_swap');
  try {
    await writeTags(late.path, { text: { title: ['My own title'] } });
    await late.scan.run();
    assertEquals((await late.read()).state, 'open');
    await error(await late.post('accept'), 409, 'proposal_changed');
    await json(await late.post('reject'));
    assertEquals((await late.read()).state, 'rejected');
    assertEquals(await late.title(), ['My own title']);
  } finally {
    await late.close();
  }
});

Deno.test('API tag fixes: the store itself never dismisses an unsettled fix', async () => {
  const late = await lateFailure('after_swap');
  try {
    const before = await late.read();
    await assertRejects(
      () => late.f.store.candidates.reject(late.fix.id),
      Error,
      'already in the file',
    );
    assertEquals(await late.read(), before);
  } finally {
    await late.close();
  }
});

Deno.test('API tag fixes: accepting, undoing and trying again each wake an idle runner', async () => {
  const { f, scan } = await fixture();
  let runner: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const root = `${f.dir}/music`;
    await Deno.mkdir(root);
    const paths = [`${root}/one.mp3`, `${root}/two.mp3`];
    for (const path of paths) {
      await tagged(path, { TIT2: 'Artist - Song', TPE1: 'Artist' });
    }
    await createLibraries(f.store).add('Fixture', root);
    await scan.run();
    const fixes = await Promise.all(paths.map(async (path) => {
      const song = (await f.store.catalog.scanFilesSnapshot())
        .find((row) => row.path === path)!;
      return (await f.store.candidates.candidatesFor('song', song.id))[0].id;
    }));
    const { credential } = await f.login('bearer');
    const post = async (id: string, route: string) =>
      await json(
        await f.json(`${base}/${id}/${route}`, 'POST', {}, credential),
      );
    await f.state.set('lookups.maxAttempts', '1');
    // Its time stands still: no timer can hide a missing wake-up.
    const time = queueClock();
    let fail = true;
    const unify = createUnify(f.store, {
      writeTags: (path, change, signal) =>
        fail && path === paths[1]
          ? Promise.reject(new Error('injected write failure'))
          : writeTags(path, change, signal),
    });
    runner = await createLookupRunner({
      store: f.store,
      state: f.state,
      dataDir: f.cfg.dataDir,
      builtin: `${f.dir}/no-plugins`,
      unify,
      clock: time.clock,
    });
    // One after another: the runner has gone back to sleep before each.
    await post(fixes[0], 'accept');
    assertEquals((await settled(f, fixes[0])).state, 'accepted');
    await post(fixes[0], 'revert');
    assertEquals((await settled(f, fixes[0])).state, 'rejected');
    await post(fixes[1], 'accept');
    await eventually(async () =>
      (await f.store.candidates.proposal(fixes[1]))!.publication.state ===
        'failed'
    );
    fail = false;
    await post(fixes[1], 'accept');
    assertEquals((await settled(f, fixes[1])).state, 'accepted');
    assertEquals((await readTextTags(paths[0])).title, ['Artist - Song']);
    assertEquals((await readTextTags(paths[1])).title, ['Song']);
    assertEquals(time.delays(), []);
  } finally {
    await runner?.close();
    await scan.close();
    await f.close();
  }
});

for (const caller of ['scan', 'dismissal'] as const) {
  Deno.test(`API tag fixes: a ${caller} that read the file before a retry replaced it keeps the way back`, async () => {
    const late = await lateFailure('before_swap');
    const candidates = late.f.store.candidates;
    const { releaseFieldPublication, finishFieldPublication } = candidates;
    try {
      const receipt = async () =>
        ((await late.read()).details.fieldPublication as {
          stagedFileHash: string;
        }).stagedFileHash;
      const before = await receipt();
      // Between the look at the old file and its consequence, a retry replaces
      // the file with the very same bytes and fails right after.
      candidates.releaseFieldPublication = async (...args) => {
        candidates.releaseFieldPublication = releaseFieldPublication;
        candidates.finishFieldPublication = () =>
          Promise.reject(new Error('injected failure after the swap'));
        await json(await late.post('accept'));
        await eventually(async () =>
          (await late.read()).publication.state === 'failed'
        );
        candidates.finishFieldPublication = finishFieldPublication;
        assertEquals(await late.title(), ['Song']);
        assertEquals(await receipt(), before);
        return await releaseFieldPublication(...args);
      };
      if (caller === 'scan') await late.scan.run();
      else await error(await late.post('reject'), 409, 'proposal_applied');
      assertEquals((await late.read()).state, 'accepted');
      await late.undo();
    } finally {
      candidates.releaseFieldPublication = releaseFieldPublication;
      candidates.finishFieldPublication = finishFieldPublication;
      await late.close();
    }
  });
}

for (const route of ['revert', 'reject'] as const) {
  Deno.test(`API tag fixes: ${route} after an Undo that failed late reports it as undone`, async () => {
    const late = await lateFailure('after_swap');
    const candidates = late.f.store.candidates;
    const { finishFieldPublication } = candidates;
    try {
      await late.scan.run();
      candidates.finishFieldPublication = () =>
        Promise.reject(new Error('injected failure after the undo'));
      await json(await late.post('revert'));
      await eventually(async () =>
        (await late.read()).publication.state === 'failed'
      );
      candidates.finishFieldPublication = finishFieldPublication;
      assertEquals((await late.read()).state, 'accepted');
      assertEquals(await late.title(), ['Artist - Song']);
      const { proposal } = await json(await late.post(route));
      assertEquals([proposal.state, proposal.publication.state], [
        'rejected',
        'none',
      ]);
      assertEquals(await late.title(), ['Artist - Song']);
    } finally {
      candidates.finishFieldPublication = finishFieldPublication;
      await late.close();
    }
  });
}

Deno.test('API tag fixes: a queued fix waits for a moved file, but not for a song that is gone', async () => {
  const { f, scan } = await fixture();
  let runner: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const root = `${f.dir}/music`;
    await Deno.mkdir(root);
    const path = `${root}/one.mp3`;
    await tagged(path, { TIT2: 'Artist - Song', TPE1: 'Artist' });
    await createLibraries(f.store).add('Fixture', root);
    await scan.run();
    const [song] = await f.store.catalog.scanFilesSnapshot();
    const [fix] = await f.store.candidates.candidatesFor('song', song.id);
    const { credential } = await f.login('bearer');
    const accept = async () =>
      await json(
        await f.json(`${base}/${fix.id}/accept`, 'POST', {}, credential),
      );
    const publication = async () =>
      (await f.store.candidates.proposal(fix.id))!.publication;
    await accept();
    // Moved while the server was off: the runner starts before the first scan.
    const moved = `${root}/moved.mp3`;
    await Deno.rename(path, moved);
    const time = queueClock();
    const run = () =>
      createLookupRunner({
        store: f.store,
        state: f.state,
        dataDir: f.cfg.dataDir,
        builtin: `${f.dir}/no-plugins`,
        clock: time.clock,
      });
    runner = await run();
    await eventually(() => time.delays().length === 1);
    assertEquals((await publication()).attempts, 1);
    assertEquals((await publication()).state, 'pending');
    await scan.run();
    time.advance(time.delays()[0]);
    assertEquals((await settled(f, fix.id)).state, 'accepted');
    assertEquals((await readTextTags(moved)).title, ['Song']);
    await runner.close();
    runner = undefined;
    await json(
      await f.json(`${base}/${fix.id}/revert`, 'POST', {}, credential),
    );
    await Deno.remove(moved);
    await scan.run();
    runner = await run();
    await eventually(async () => (await publication()).attempts === 1);
    await eventually(async () =>
      (await publication()).state === 'failed' || time.delays().length > 0
    );
    assertEquals((await publication()).state, 'failed');
  } finally {
    await runner?.close();
    await scan.close();
    await f.close();
  }
});

Deno.test('API tag fixes: a file that stays away is reported as not found', async () => {
  const { f, scan } = await fixture();
  let runner: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const root = `${f.dir}/music`;
    await Deno.mkdir(root);
    const path = `${root}/one.mp3`;
    await tagged(path, { TIT2: 'Artist - Song', TPE1: 'Artist' });
    await createLibraries(f.store).add('Fixture', root);
    await scan.run();
    const [song] = await f.store.catalog.scanFilesSnapshot();
    const [fix] = await f.store.candidates.candidatesFor('song', song.id);
    const { credential } = await f.login('bearer');
    await f.state.set('lookups.maxAttempts', '1');
    await json(
      await f.json(`${base}/${fix.id}/accept`, 'POST', {}, credential),
    );
    await Deno.remove(path);
    runner = await start(f, scan);
    const read = async () => (await f.store.candidates.proposal(fix.id))!;
    await eventually(async () => (await read()).publication.state === 'failed');
    assertEquals(
      (await read()).publication.error?.message,
      'The file was not found. Scan the library, then try again.',
    );
  } finally {
    await runner?.close();
    await scan.close();
    await f.close();
  }
});

/** A queued fix whose song file is something else by the time it is written. */
async function changedTarget(
  change: (path: string, root: string, dir: string) => Promise<void>,
) {
  const { f, scan } = await fixture();
  let runner: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const root = `${f.dir}/music`;
    await Deno.mkdir(`${root}/Album`, { recursive: true });
    const path = `${root}/Album/one.mp3`;
    await tagged(path, { TIT2: 'Artist - Song', TPE1: 'Artist' });
    await createLibraries(f.store).add('Fixture', root);
    await scan.run();
    const [song] = await f.store.catalog.scanFilesSnapshot();
    const [fix] = await f.store.candidates.candidatesFor('song', song.id);
    const { credential } = await f.login('bearer');
    const accept = () =>
      f.json(`${base}/${fix.id}/accept`, 'POST', {}, credential);
    await json(await accept());
    await change(path, root, f.dir);
    const time = queueClock();
    runner = await createLookupRunner({
      store: f.store,
      state: f.state,
      dataDir: f.cfg.dataDir,
      builtin: `${f.dir}/no-plugins`,
      clock: time.clock,
    });
    const read = async () => (await f.store.candidates.proposal(fix.id))!;
    await eventually(async () => (await read()).publication.attempts === 1);
    await eventually(async () =>
      (await read()).publication.state === 'failed' || time.delays().length > 0
    );
    const { publication } = await read();
    const again = publication.state === 'failed' ? await accept() : undefined;
    return { publication, again };
  } finally {
    await runner?.close();
    await scan.close();
    await f.close();
  }
}

for (
  const [name, change] of [
    ['a link', async (path, _root, dir) => {
      await Deno.rename(path, `${dir}/elsewhere.mp3`);
      await Deno.symlink(`${dir}/elsewhere.mp3`, path);
    }],
    ['a link to nothing', async (path, _root, dir) => {
      await Deno.remove(path);
      await Deno.symlink(`${dir}/nothing.mp3`, path);
    }],
    ['a folder', async (path) => {
      await Deno.remove(path);
      await Deno.mkdir(path);
    }],
    ['outside its library', async (_path, root, dir) => {
      await Deno.rename(`${root}/Album`, `${dir}/Album`);
      await Deno.symlink(`${dir}/Album`, `${root}/Album`);
    }],
  ] as [string, Parameters<typeof changedTarget>[0]][]
) {
  Deno.test(`API tag fixes: a song that is now ${name} is refused at once, not reported as missing`, async () => {
    const { publication, again } = await changedTarget(change);
    assertEquals([publication.state, publication.attempts], ['failed', 1]);
    assertEquals(
      publication.error?.message,
      'The file was not changed because it is now a link, a folder or outside its library.',
    );
    await error(again!, 409, 'proposal_changed');
  });
}

Deno.test('API tag fixes: a missing song file and a missing folder are tried again', async () => {
  for (
    const gone of [
      (path: string) => Deno.remove(path),
      (_path: string, root: string) =>
        Deno.remove(`${root}/Album`, { recursive: true }),
    ]
  ) {
    const { publication } = await changedTarget(gone);
    assertEquals([publication.state, publication.attempts], ['pending', 1]);
  }
});

/** A dismissed fix is applied again, and that save fails too, right before or
 * right after the file is replaced. */
async function lateReaccept(when: 'before_swap' | 'after_swap') {
  const late = await lateFailure('before_swap');
  const candidates = late.f.store.candidates;
  const { stageFieldPublication, finishFieldPublication } = candidates;
  try {
    await json(await late.post('reject'));
    if (when === 'before_swap') {
      candidates.stageFieldPublication = async (...args) => {
        await stageFieldPublication(...args);
        throw new Error('injected failure before the swap');
      };
    } else {
      candidates.finishFieldPublication = () =>
        Promise.reject(new Error('injected failure after the swap'));
    }
    await json(await late.post('accept'));
    await eventually(async () =>
      (await late.read()).publication.state === 'failed'
    );
    assertEquals((await late.read()).state, 'rejected');
    assertEquals(await late.title(), [
      when === 'after_swap' ? 'Song' : 'Artist - Song',
    ]);
    return late;
  } catch (error) {
    await late.close();
    throw error;
  } finally {
    Object.assign(candidates, {
      stageFieldPublication,
      finishFieldPublication,
    });
  }
}

for (const when of ['before_swap', 'after_swap'] as const) {
  Deno.test(`API tag fixes: a dismissed fix that failed again (${when}) can be put away after another edit`, async () => {
    const late = await lateReaccept(when);
    try {
      const receipt = async () =>
        (await late.read()).details.fieldPublication as {
          original: { values: unknown };
          after: unknown;
        };
      const { original, after } = await receipt();
      await writeTags(late.path, { text: { title: ['My own title'] } });
      await late.scan.run();
      const { proposal } = await json(await late.post('reject'));
      assertEquals(proposal.state, 'rejected');
      await json(await late.post('reject'));
      assertEquals(await late.title(), ['My own title']);
      // What the file had, and was to get, stays on record.
      assertEquals((await receipt()).original, original);
      assertEquals((await receipt()).after, after);
    } finally {
      await late.close();
    }
  });
}

Deno.test('API tag fixes: a dismissed fix that is in the file after all offers Undo instead', async () => {
  const late = await lateReaccept('after_swap');
  try {
    await error(await late.post('reject'), 409, 'proposal_applied');
    const fix = await late.read();
    assertEquals([fix.state, fix.publication.state], ['accepted', 'none']);
    await late.undo();
  } finally {
    await late.close();
  }
});

Deno.test('API tag fixes: a dismissed fix that failed again can be put away when its song is gone', async () => {
  const late = await lateReaccept('before_swap');
  try {
    await Deno.remove(late.path);
    await error(await late.post('reject'), 409, 'library_unavailable');
    await late.scan.run();
    await json(await late.post('reject'));
    assertEquals((await late.read()).state, 'rejected');
  } finally {
    await late.close();
  }
});

Deno.test('API tag fixes: an applied fix keeps its record when Undo failed and the tags were edited', async () => {
  const late = await lateFailure('after_swap');
  const candidates = late.f.store.candidates;
  const { finishFieldPublication } = candidates;
  try {
    await late.scan.run();
    candidates.finishFieldPublication = () =>
      Promise.reject(new Error('injected failure after the undo'));
    await json(await late.post('revert'));
    await eventually(async () =>
      (await late.read()).publication.state === 'failed'
    );
    candidates.finishFieldPublication = finishFieldPublication;
    await writeTags(late.path, { text: { title: ['My own title'] } });
    const before = await late.read();
    assertEquals(before.state, 'accepted');
    await error(await late.post('reject'), 409, 'proposal_changed');
    assertEquals(await late.read(), before);
  } finally {
    candidates.finishFieldPublication = finishFieldPublication;
    await late.close();
  }
});

for (
  const [name, spoil] of [
    ['cannot be opened', (path: string) => Deno.chmod(path, 0o200)],
    [
      'is not music any more',
      (path: string) => Deno.writeTextFile(path, 'not music'),
    ],
  ] as const
) {
  Deno.test(`API tag fixes: a file that ${name} is left alone, whether applying, trying again or undoing`, async () => {
    const late = await lateFailure('before_swap');
    const copy = `${late.f.dir}/copy.mp3`;
    const refused = async (route: string) => {
      const before = await late.read();
      await Deno.copyFile(late.path, copy);
      await spoil(late.path);
      await error(await late.post(route), 409, 'library_unavailable');
      assertEquals(await late.read(), before);
      await Deno.chmod(late.path, 0o600);
      await Deno.copyFile(copy, late.path);
    };
    try {
      await refused('accept'); // The failed attempt left a receipt.
      await late.scan.run();
      await refused('accept'); // The scan settled it: a first attempt again.
      await json(await late.post('accept'));
      assertEquals((await settled(late.f, late.fix.id)).state, 'accepted');
      await refused('revert');
      await late.undo();
    } finally {
      await late.close();
    }
  });
}
