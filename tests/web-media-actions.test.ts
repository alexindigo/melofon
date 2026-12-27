import { assertEquals, assertRejects } from '@std/assert';
import {
  createMediaActions,
  type MediaActionCatalog,
  runMediaAction,
} from '../web/src/client/media-actions.ts';
import type {
  EnqueueOptions,
  MediaReference,
} from '../web/src/protocol/playback.ts';
import { windowRows } from '../web/src/ui/primitives/window-rows.ts';

function fixture() {
  const reads: unknown[] = [];
  const writes: {
    references: readonly MediaReference[];
    options: EnqueueOptions;
  }[] = [];
  const catalog: MediaActionCatalog = {
    album(id, scope) {
      reads.push(['album', id, scope]);
      return Promise.resolve({
        songs: [{ id: `${id}:track1` }, { id: `${id}:track2` }],
      });
    },
    artistAlbums(id, scope) {
      return function read(offset) {
        reads.push(['artistAlbums', id, scope, offset]);
        return Promise.resolve({
          offset,
          total: 2,
          items: [{ id: `album${offset}` }],
        });
      };
    },
    mix(kind, id, scope) {
      reads.push(['mix', kind, id, scope]);
      return Promise.resolve([{ id: 'mix1' }, { id: 'mix2' }]);
    },
  };
  return {
    catalog,
    reads,
    writes,
    capturePlayer() {
      return function enqueue(
        references: readonly MediaReference[],
        options: EnqueueOptions,
      ) {
        writes.push({ references, options });
        return Promise.resolve();
      };
    },
  };
}

const signal = new AbortController().signal;

Deno.test('episode queue actions reuse next and end placement without catalog expansion', async () => {
  const ports = fixture();
  const episode = { kind: 'episode', id: 'one' } as const;
  await runMediaAction(ports, 'next', episode, [], signal);
  await runMediaAction(ports, 'end', episode, [], signal);
  assertEquals(ports.writes, [
    { references: [episode], options: { where: 'next' } },
    { references: [episode], options: { where: 'end' } },
  ]);
  assertEquals(ports.reads, []);
  await assertRejects(
    () => runMediaAction(ports, 'instant', episode, [], signal),
    Error,
    'not available',
  );
});
Deno.test('queue placements send only the corresponding intent; folder stays recursive', async () => {
  const ports = fixture();
  const folder = { kind: 'folder', libraryId: 'home', path: '' } as const;
  const album = { kind: 'album', id: 'x' } as const;
  await runMediaAction(ports, 'play', album, [], signal);
  await runMediaAction(ports, 'next', folder, ['home'], signal);
  await runMediaAction(ports, 'end', folder, ['home'], signal);
  await runMediaAction(ports, 'mix', folder, ['home'], signal);
  assertEquals(ports.reads, []);
  assertEquals(ports.writes, [
    { references: [album], options: { clear: true, startPlaying: true } },
    { references: [folder], options: { where: 'next' } },
    { references: [folder], options: { where: 'end' } },
    { references: [folder], options: { where: 'mix' } },
  ]);
});

Deno.test('playlist actions leave expansion to the selected queue', async () => {
  const ports = fixture();
  const playlist = { kind: 'playlist', id: 'commute' } as const;
  await runMediaAction(ports, 'play', playlist, [], signal);
  await runMediaAction(ports, 'end', playlist, [], signal);
  await assertRejects(
    () => runMediaAction(ports, 'instant', playlist, [], signal),
    Error,
    'Instant Mix is not available for playlists.',
  );
  assertEquals(ports.reads, []);
  assertEquals(ports.writes, [
    { references: [playlist], options: { clear: true, startPlaying: true } },
    { references: [playlist], options: { where: 'end' } },
  ]);
});

Deno.test('scoped artist expands every album page only in scope and queues ordered tracks', async () => {
  const ports = fixture();
  await runMediaAction(ports, 'play', { kind: 'artist', id: 'artist' }, [
    'home',
  ], signal);
  assertEquals(ports.reads, [
    ['artistAlbums', 'artist', ['home'], 0],
    ['album', 'album0', ['home']],
    ['artistAlbums', 'artist', ['home'], 1],
    ['album', 'album1', ['home']],
  ]);
  assertEquals(ports.writes, [{
    references: [
      'album0:track1',
      'album0:track2',
      'album1:track1',
      'album1:track2',
    ].map((id) => ({ kind: 'song' as const, id })),
    options: { clear: true, startPlaying: true },
  }]);
});

Deno.test('Instant Mix captures the destination before preparing its scoped replacement', async () => {
  const ports = fixture();
  const capture = ports.capturePlayer;
  ports.capturePlayer = () => {
    ports.reads.push('capture');
    return capture();
  };
  await runMediaAction(
    ports,
    'instant',
    { kind: 'song', id: 'seed' },
    ['home'],
    signal,
  );
  assertEquals(ports.reads, ['capture', ['mix', 'song', 'seed', ['home']]]);
  assertEquals(ports.writes, [{
    references: [{ kind: 'song', id: 'mix1' }, { kind: 'song', id: 'mix2' }],
    options: { clear: true, startPlaying: true },
  }]);
});

Deno.test('aborted preparation, empty replacement and absent destination never write', async () => {
  const item = { kind: 'song', id: 'seed' } as const;
  const ports = fixture();
  const request = new AbortController();
  const action = runMediaAction(ports, 'instant', item, [], request.signal);
  request.abort();
  await assertRejects(() => action, DOMException, 'aborted');
  ports.catalog.mix = () => Promise.resolve([]);
  await assertRejects(
    () => runMediaAction(ports, 'instant', item, [], signal),
    Error,
    'No songs',
  );
  await assertRejects(
    () =>
      runMediaAction(
        {
          ...ports,
          capturePlayer: () => null,
        },
        'instant',
        item,
        [],
        signal,
      ),
    Error,
    'Choose an available player',
  );
  assertEquals(ports.writes, []);
  assertEquals(ports.reads, [['mix', 'song', 'seed', []]]);
});

Deno.test('session reset aborts admitted actions and fences late reads and write errors', async () => {
  const ports = fixture();
  const errors: unknown[] = [];
  const replies: PromiseWithResolvers<readonly { id: string }[]>[] = [];
  const signals: AbortSignal[] = [];
  const failedWrite = Promise.withResolvers<void>();
  const writeStarted = Promise.withResolvers<void>();
  const song = { kind: 'song', id: 'seed' } as const;
  ports.catalog.mix = (_kind, _id, _scope, signal) => {
    signals.push(signal);
    const reply = Promise.withResolvers<readonly { id: string }[]>();
    replies.push(reply);
    return reply.promise;
  };
  const capture = ports.capturePlayer;
  const actions = createMediaActions({
    ...ports,
    capturePlayer: () => (references, options) => {
      if (references[0]?.kind === 'song' && references[0].id === 'old-write') {
        writeStarted.resolve();
        return failedWrite.promise;
      }
      return capture()(references, options);
    },
    reportError: (error) => errors.push(error),
  });
  const oldRead = actions.run('instant', song, []);
  const oldWrite = actions.run('end', { kind: 'song', id: 'old-write' }, []);
  await writeStarted.promise;
  actions.reset();
  const newRead = actions.run('instant', song, []);
  assertEquals(signals.map((signal) => signal.aborted), [true, false]);

  // Neither transport cooperates with abort once it has started.
  replies[0]!.resolve([{ id: 'old' }]);
  failedWrite.reject(new Error('Old write failed'));
  await Promise.all([oldRead, oldWrite]);
  assertEquals(ports.writes, []);
  assertEquals(errors, []);
  await actions.run('instant', song, []);
  assertEquals(
    replies.length,
    2,
    'An old finalizer cannot release the new action',
  );
  assertEquals(errors.length, 1, 'The current session gets the busy notice');

  replies[1]!.resolve([{ id: 'new' }]);
  await newRead;
  assertEquals(ports.writes, [{
    references: [{ kind: 'song', id: 'new' }],
    options: { clear: true, startPlaying: true },
  }]);
});

Deno.test('virtual window pins at most one additional row and preserves document order', () => {
  assertEquals(windowRows(100, 103, 10_000, 7), [7, 100, 101, 102]);
  assertEquals(windowRows(100, 103, 10_000, 9_999), [100, 101, 102, 9_999]);
  assertEquals(windowRows(100, 103, 10_000, 101), [100, 101, 102]);
  assertEquals(windowRows(100, 103, 103, 103), [100, 101, 102]);
  assertEquals(windowRows(0, 0, 0, 0), []);
});
