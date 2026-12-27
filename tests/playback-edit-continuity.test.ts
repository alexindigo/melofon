// Every queue edit around a natural fade, heard on two real AirPlay sessions.
import { assertEquals, assertThrows } from '@std/assert';
import {
  type Edit,
  editContinuity,
  EDITS,
  heardRuns,
  MOMENTS,
} from './helpers/edit-continuity.ts';
import {
  CONNECTION_STRATEGIES,
  type ConnectionStrategy,
} from '../src/connection-strategy.ts';

const strategies = Object.keys(CONNECTION_STRATEGIES) as ConnectionStrategy[];
type Case = Parameters<typeof editContinuity>[0];
const cases: Case[] = [
  {
    edit: 'append while repeating all',
    moment: 'during',
    strategy: 'melofon',
  },
  {
    edit: 'append while repeating all',
    moment: 'during',
    strategy: 'owntone',
  },
  // Clearing at the other two moments, and once with the next song sent whole.
  { edit: 'clear what comes next', moment: 'before', strategy: 'owntone' },
  { edit: 'clear what comes next', moment: 'after', strategy: 'owntone' },
  {
    edit: 'clear what comes next',
    moment: 'during',
    strategy: 'melofon',
    crossfade: false,
  },
  // Each other edit once, rotating the moment and the connection strategy.
  ...EDITS.filter((edit: Edit) => edit !== 'append while repeating all').map((
    edit,
    i,
  ) => ({
    edit,
    moment: MOMENTS[i % MOMENTS.length],
    strategy: strategies[Math.floor(i / MOMENTS.length) % strategies.length],
  })),
];
for (const { edit, moment, strategy, crossfade = true } of cases) {
  const boundary = crossfade ? 'a fade' : 'the last half second';
  Deno.test({
    name: `queue edit keeps sound: ${edit} ${moment} ${boundary} (${strategy})`,
    sanitizeOps: false,
    sanitizeResources: false,
    async fn() {
      await editContinuity({ edit, moment, strategy, crossfade });
    },
  });
}

Deno.test('the heard-audio check sees silence and pauses inside a run', () => {
  const song = (frames: number) => new Uint8Array(frames * 4).fill(7);
  const range = (atMs: number, pcm: Uint8Array) => ({
    epoch: 1,
    sequence: 0,
    ssrc: 1,
    timestamp: 0,
    frames: pcm.length / 4,
    atMs,
    endMs: atMs + pcm.length / 4 * 1000 / 44100,
    pcm,
  });
  const heard = (...ranges: ReturnType<typeof range>[]) =>
    heardRuns([{ ranges, issues: [], clockUncertaintyMs: 0.5 }]);
  const silence = new Uint8Array(441 * 4);

  // Ten milliseconds each; padding around the run is not part of it.
  const [run] = heard(
    range(0, silence),
    range(10, song(441)),
    range(20.9, song(441)),
    range(30.9, silence),
  );
  assertEquals(run.pcm, song(882));
  assertEquals([run.fromMs, Math.round(run.toMs)], [10, 31]);
  assertEquals(
    heard(range(0, song(441)), range(10, silence), range(20, song(441)))[0].pcm
      .length / 4,
    3 * 441,
    'inserted silence stays part of the run',
  );
  assertThrows(
    () => heard(range(0, song(441)), range(15, song(441))),
    Error,
    'silence of 5',
  );
});
