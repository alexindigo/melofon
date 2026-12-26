import { assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  fieldPublication,
  fieldPublicationOutcome,
  FieldPublicationUnreadableError,
  fieldTarget,
  prepareFieldPublication,
  proposalFieldFixes,
  publicationExpected,
  publicationValues,
  selectFieldFixes,
  TagFixSelectionError,
} from '../src/field-fixes.ts';
import {
  type Candidate,
  hasUnsettledPublication,
  ProposalChangedError,
  SongFileMissingError,
  SongFileRefusedError,
} from '../src/store/candidates.ts';
import { textTagFileHash } from '../src/tags.ts';
import type { FieldFixes, TextField } from '../src/cleanup-rules.ts';
import { openStore } from '../src/store/index.ts';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { createDecisions } from '../src/decisions.ts';
import { createUnify } from '../src/unify.ts';
import { tagged } from './helpers/tagged.ts';

const fields: FieldFixes = {
  title: {
    before: [' Artist - Song '],
    after: ['Song'],
    reason: 'title_cleanup',
  },
  artists: {
    before: [' Artist ', 'Guest'],
    after: ['Artist', 'Guest'],
    reason: 'transport_characters',
  },
};
const candidate: Candidate = {
  id: 'fixture',
  entityType: 'song',
  entityId: 'song',
  kind: 'fields',
  source: 'fixture',
  confidence: 'medium',
  imageHash: 'payload',
  imageExt: 'fields',
  libraryId: 'library',
  origin: 'song',
  state: 'open',
  foundAtMs: 1,
  decidedAtMs: null,
  details: { fields },
};

Deno.test('field fixes: validate payloads and select exact original order without guessing fields', () => {
  assertEquals(proposalFieldFixes(candidate), fields);
  assertEquals(selectFieldFixes(fields), fields);
  assertEquals(Object.keys(selectFieldFixes(fields, ['artists', 'title'])), [
    'title',
    'artists',
  ]);
  assertEquals(selectFieldFixes(fields, ['title']), { title: fields.title });
  for (
    const selection of [[], ['title', 'title'], ['album']] as TextField[][]
  ) {
    assertThrows(
      () => selectFieldFixes(fields, selection),
      TagFixSelectionError,
    );
  }
  for (
    const input of [null, [], {}, { unknown: fields.title }, {
      title: { before: [], after: ['Song'] },
    }, { title: { before: null, after: ['Bad\0value'] } }]
  ) {
    assertThrows(
      () => proposalFieldFixes({ ...candidate, details: { fields: input } }),
      ProposalChangedError,
    );
  }
});

Deno.test('field fixes: durable receipts bind accept and revert to their opposite exact values', () => {
  const original = { values: { title: null } };
  const after = { title: ['Song'] };
  const payload = {
    token: 'fixture',
    direction: 'accept' as const,
    original,
    after,
  };
  assertEquals(fieldPublication(candidate), undefined);
  assertEquals(
    fieldPublication({ ...candidate, details: { fieldPublication: payload } }),
    payload,
  );
  assertEquals(publicationExpected(payload), original.values);
  assertEquals(publicationValues(payload), after);
  const revert = { ...payload, direction: 'revert' as const };
  assertEquals(publicationExpected(revert), after);
  assertEquals(publicationValues(revert), original.values);
  assertThrows(
    () =>
      fieldPublication({
        ...candidate,
        details: { fieldPublication: { token: 3 } },
      }),
    ProposalChangedError,
  );
});

Deno.test('field fixes: a payload persistence failure rolls its already-enqueued job back', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'fields-atomic-' });
  const store = await openStore(dir);
  try {
    const [saved] = await store.candidates.addCandidates([candidate]);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await assertRejects(
      () =>
        store.candidates.queueFieldPublication(saved, {
          after: { title: ['Song'] },
          circular,
        }),
      TypeError,
      'circular',
    );
    assertEquals(await store.candidates.byId(saved.id), saved);
    assertEquals((await store.lookups.stats('core.unify')).waiting, 0);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('field fixes: an injected writer returning without publication cannot confirm the proposal', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'fields-no-publication-' });
  const root = `${dir}/music`;
  const store = await openStore(`${dir}/db`);
  try {
    await Deno.mkdir(root);
    const path = `${root}/song.mp3`;
    await tagged(path, { TIT2: 'Artist - Song', TPE1: 'Artist' });
    await createLibraries(store).add('Fixture', root);
    await scanLibrary(store);
    const [song] = await store.catalog.scanFilesSnapshot();
    const [choice] = await store.candidates.candidatesFor('song', song.id);
    const bytes = await Deno.readFile(path);
    await createDecisions(store).accept(choice.id);
    const job = (await store.lookups.claimNext('core.unify'))!;
    await assertRejects(() =>
      createUnify(store, {
        writeTags: () => Promise.resolve(),
      })(job, new AbortController().signal), Error);
    assertEquals((await store.candidates.byId(choice.id))!.state, 'open');
    assertEquals(await Deno.readFile(path), bytes);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('field fixes: new selection is allowed only without a staged publication receipt', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'fields-reselection-' });
  const root = `${dir}/music`;
  const store = await openStore(`${dir}/db`);
  try {
    await Deno.mkdir(root);
    const path = `${root}/song.mp3`;
    await tagged(path, {
      TIT2: 'Artist - Song',
      TPE1: 'Artist',
      TALB: ' Album ',
    });
    await createLibraries(store).add('Fixture', root);
    await scanLibrary(store);
    const [song] = await store.catalog.scanFilesSnapshot();
    const [choice] = await store.candidates.candidatesFor('song', song.id);
    const before = await Deno.readFile(path);
    const previous = await prepareFieldPublication(store, choice, 'accept');
    const failed = {
      ...choice,
      details: { ...choice.details, fieldPublication: previous },
    };
    const subset = await prepareFieldPublication(store, failed, 'accept', [
      'title',
    ]);
    assertEquals(subset.after, { title: ['Song'] });
    assertEquals(subset.original.values, { title: ['Artist - Song'] });
    assertEquals(subset.token === previous.token, false);
    await assertRejects(() =>
      prepareFieldPublication(
        store,
        {
          ...failed,
          details: {
            ...failed.details,
            fieldPublication: {
              ...previous,
              stagedFileHash: 'may-have-swapped',
            },
          },
        },
        'accept',
        ['title'],
      ), TagFixSelectionError);
    assertEquals(await Deno.readFile(path), before);
    const decisions = createDecisions(store);
    await decisions.accept(choice.id);
    const job = (await store.lookups.claimNext('core.unify'))!;
    await assertRejects(
      () =>
        createUnify(store, {
          writeTags: () => Promise.reject(new Error('failed before staging')),
        })(job, new AbortController().signal),
      Error,
      'failed before staging',
    );
    await store.lookups.finish(job.id, {
      state: 'failed',
      error: 'failed before staging',
    });
    await decisions.accept(choice.id, { fields: ['title'] });
    const retry = (await store.lookups.claimNext('core.unify'))!;
    await createUnify(store)(retry, new AbortController().signal);
    assertEquals((await store.candidates.byId(choice.id))!.state, 'accepted');
    assertEquals(
      fieldPublication((await store.candidates.byId(choice.id))!)!.after,
      { title: ['Song'] },
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('field fixes: the file decides what became of an unfinished publication', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'fields-outcome-' });
  const path = `${dir}/song.mp3`;
  try {
    const accept = {
      token: 'fixture',
      direction: 'accept' as const,
      original: { values: { title: ['Old'], album: null } },
      after: { title: ['New'], album: ['Album'] },
    };
    const revert = { ...accept, direction: 'revert' as const };
    const receipt = { stagedFileHash: 'another file' };
    const outcomes = async (tags: Record<string, string>) => {
      await tagged(path, tags);
      return [
        await fieldPublicationOutcome(path, { ...accept, ...receipt }),
        await fieldPublicationOutcome(path, { ...revert, ...receipt }),
      ];
    };
    assertEquals(await outcomes({ TIT2: 'Old' }), ['unwritten', 'written']);
    assertEquals(await outcomes({ TIT2: 'New', TALB: 'Album' }), [
      'written',
      'unwritten',
    ]);
    // Equal values without a receipt are somebody else's work.
    assertEquals(await fieldPublicationOutcome(path, accept), 'changed');
    assertEquals(await outcomes({ TIT2: 'New' }), ['changed', 'changed']);
    assertEquals(
      await fieldPublicationOutcome(path, {
        ...accept,
        stagedFileHash: await textTagFileHash(path),
      }),
      'written',
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
  const unsettled = (receipt?: Record<string, unknown>) =>
    hasUnsettledPublication({
      kind: 'fields',
      details: { fieldPublication: receipt },
    });
  assertEquals(
    [
      unsettled(),
      unsettled({}),
      unsettled({ stagedFileHash: 'x', completed: true }),
      unsettled({ stagedFileHash: 'x' }),
      unsettled({ stagedFileHash: 'x', completed: false }),
    ],
    [false, false, false, true, true],
  );
});

Deno.test('field fixes: only an absent song file is missing; a storage error is neither missing nor a refusal', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'fields-target-' });
  const root = `${dir}/music`;
  const path = `${root}/song.mp3`;
  const store = await openStore(`${dir}/db`);
  const lstat = Deno.lstat;
  try {
    await Deno.mkdir(root);
    await tagged(path, { TIT2: 'Artist - Song', TPE1: 'Artist' });
    await createLibraries(store).add('Fixture', root);
    await scanLibrary(store);
    const [song] = await store.catalog.scanFilesSnapshot();
    const [fix] = await store.candidates.candidatesFor('song', song.id);
    assertEquals((await fieldTarget(store, fix)).song.path, path);
    Deno.lstat = (target) =>
      String(target) === path
        ? Promise.reject(
          Object.assign(new Error('Input/output error'), { code: 'EIO' }),
        )
        : lstat(target);
    await assertRejects(
      () => fieldTarget(store, fix),
      FieldPublicationUnreadableError,
      'cannot be read',
    );
    Deno.lstat = lstat;
    await Deno.rename(path, `${dir}/away.mp3`);
    await assertRejects(() => fieldTarget(store, fix), SongFileMissingError);
    await Deno.symlink(`${dir}/away.mp3`, path);
    await assertRejects(() => fieldTarget(store, fix), SongFileRefusedError);
  } finally {
    Deno.lstat = lstat;
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
