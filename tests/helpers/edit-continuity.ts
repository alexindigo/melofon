// Edit a playing queue around a natural fade and prove what each speaker heard.
// Expected audio comes from the source PCM, the recorded fades and the position
// each source was opened at, never from the sender's own counters.
import { assert, assertEquals } from '@std/assert';
import type { ConnectionStrategy } from '../../src/connection-strategy.ts';
import type { CrossfadeRecord } from '../../src/playback-mix.ts';
import { crossfadeReference } from './crossfade-proof.ts';
import { nativeHttpFixture } from './playback-native-http.ts';
import { renderScheduledAudio } from './raop-scheduled-consumer.ts';
import {
  concatenate,
  timelineControl,
  timelinePcm,
  timelineUntil,
} from './timeline-proof.ts';

export const EDITS = [
  'append',
  'append while repeating all',
  'insert next',
  'move later song next',
  'remove next',
  'remove later song',
  'clear',
  'repeat one',
  'repeat all',
  'shuffle',
  'consume',
  'crossfade',
  'add speaker',
  'remove speaker',
  'clear what comes next',
] as const;
export const MOMENTS = ['before', 'during', 'after'] as const;
export type Edit = typeof EDITS[number];
export type Moment = typeof MOMENTS[number];

const RATE = 44100, FADE_MS = 500, SONG_MS = 1500;
/** Edits that change which song follows the current one. */
const CHANGES_NEXT = new Set<Edit>([
  'insert next',
  'move later song next',
  'remove next',
  'repeat one',
  'shuffle',
  'clear what comes next',
]);

type Opened = { entryId: number; startMs: number };
type Boundary = Pick<
  CrossfadeRecord,
  'outgoingEntryId' | 'incomingEntryId' | 'appliedFrames'
>;
type Run = { key: string; opened: Opened[]; fades: Boundary[] };

/** Without a fade nothing is recorded: songs follow as played, then as queued. */
function plainBoundaries(run: Run, queued: readonly number[]): Boundary[] {
  const played = run.opened.map(({ entryId }) => entryId);
  const at = queued.indexOf(played.at(-1)!);
  const rest = at < 0 ? [] : queued.slice(at + 1);
  const order = [...played, ...rest];
  return order.slice(1).map((incomingEntryId, i) => ({
    outgoingEntryId: order[i],
    incomingEntryId,
    appliedFrames: 0n,
  }));
}

/** One uninterrupted run of the player: its first source and every boundary. */
function runAudio(run: Run, part: (entryId: number) => Uint8Array) {
  const [first] = run.opened;
  const from = Math.round(first.startMs * RATE / 1000) * 4;
  let pcm = part(first.entryId).subarray(from);
  const starts = [{ entryId: first.entryId, frame: -from / 4 }];
  for (const fade of run.fades) {
    assertEquals(fade.outgoingEntryId, starts.at(-1)!.entryId);
    const incoming = part(fade.incomingEntryId!);
    const frames = Number(fade.appliedFrames);
    starts.push({
      entryId: fade.incomingEntryId!,
      frame: pcm.length / 4 - frames,
    });
    // The reference mixes whole parts; only this boundary's tail is needed.
    const tail = pcm.subarray(pcm.length - frames * 4);
    pcm = frames
      ? concatenate([
        pcm.subarray(0, pcm.length - frames * 4),
        crossfadeReference([tail, incoming], frames).pcm,
      ])
      : concatenate([pcm, incoming]);
  }
  return { pcm, starts };
}

type Heard = {
  pcm: Uint8Array;
  fromMs: number;
  toMs: number;
  /** How late this clock may run against the sender's. */
  lateMs: number;
};

/** What a speaker played, one entry per uninterrupted run, on its own clock.
 * Songs never contain a zero frame, silence always does. Silence before the
 * first and after the last real frame is padding; any in between stays, so the
 * run no longer equals the songs. A pause between two packets fails here. */
export function heardRuns(
  replays: Pick<
    ReturnType<typeof renderScheduledAudio>,
    'ranges' | 'issues' | 'clockUncertaintyMs'
  >[],
): Heard[] {
  return replays.flatMap(({ ranges, issues, clockUncertaintyMs }) => {
    assertEquals(issues, []);
    const epochs = new Map<number, typeof ranges>();
    for (const range of ranges) {
      epochs.set(range.epoch, [...epochs.get(range.epoch) ?? [], range]);
    }
    return [...epochs.values()].flatMap((run) => {
      const pcm = concatenate(run.map((range) => range.pcm));
      const words = new Uint32Array(pcm.buffer);
      const from = words.findIndex((word) => word !== 0);
      if (from < 0) return [];
      const to = words.findLastIndex((word) => word !== 0) + 1;
      // Each clock sample is off by at most the uncertainty, in either way.
      const tolerance = 2 * (clockUncertaintyMs ?? 0) + 1000 / RATE;
      let frame = 0, fromMs = 0, toMs = 0;
      for (const [i, range] of run.entries()) {
        const first = frame, previous = run[i - 1];
        frame += range.frames;
        if (previous && first > from && first < to) {
          const pauseMs = range.atMs - previous.endMs;
          assert(
            pauseMs <= tolerance,
            `silence of ${pauseMs} ms, ${first - from} frames into a run`,
          );
        }
        if (first <= from && from < frame) {
          fromMs = range.atMs + (from - first) * 1000 / RATE;
        }
        if (first < to && to <= frame) {
          toMs = range.atMs + (to - first) * 1000 / RATE;
        }
      }
      return [{
        pcm: pcm.slice(from * 4, to * 4),
        fromMs,
        toMs,
        lateMs: clockUncertaintyMs ?? 0,
      }];
    });
  });
}

/** Where in the expected audio this speaker started, or -1 when what it heard
 * is not one exact piece of it. */
function heardFrom(heard: Uint8Array, expected: Uint8Array) {
  const a = new Uint32Array(heard.slice().buffer);
  const b = new Uint32Array(expected.slice().buffer);
  for (let from = 0; from + a.length <= b.length; from++) {
    if (a.every((frame, i) => frame === b[from + i])) return from;
  }
  return -1;
}
/** Packets a speaker could not play in time, for failure messages only. */
const lateFrames = (
  sessions: Parameters<typeof renderScheduledAudio>[0][],
  nowMs: number,
) =>
  sessions.map((session) =>
    renderScheduledAudio(session, nowMs).discarded
      .filter(({ reason }) => reason === 'late')
      .map(({ epoch, timestamp, frames }) => [epoch, timestamp, frames])
  );

export async function editContinuity(
  { edit, moment, strategy, crossfade = true, song = 'later' }: {
    edit: Edit;
    moment: Moment;
    strategy: ConnectionStrategy;
    crossfade?: boolean;
    /** The first song was started by Play, a later one by the song before. */
    song?: 'first' | 'later';
  },
): Promise<{ silenceMs: number[] }> {
  const parts = Array.from(
    { length: 5 },
    (_, i) => timelinePcm(SONG_MS * RATE / 1000 + i * 37, i + 1),
  );
  // Songs which follow each other stay in one native epoch. Reopened input
  // always starts another.
  const runs: Run[] = [];
  const opened = (source: Opened) => {
    const key = `${f!.native.id}/${f!.native.epoch}`;
    if (runs.at(-1)?.key === key) runs.at(-1)!.opened.push(source);
    else runs.push({ key, opened: [source], fades: [] });
  };
  let f: Awaited<ReturnType<typeof nativeHttpFixture>> | undefined;
  const fixture = f = await nativeHttpFixture({
    pcm: parts[0],
    additionalPcm: parts.slice(1),
    receiverCount: 2,
    receiverSelection: [true, edit !== 'add speaker'],
    sourceOpened: ({ entryId, startMs }) => opened({ entryId, startMs }),
    crossfadeObserved: (fade) => runs.at(-1)!.fades.push(fade),
  });
  const { playback, receivers } = fixture;
  try {
    for (const id of ['1', '2']) {
      fixture.outputs.update(id, { connectionStrategy: strategy });
    }
    const control = await timelineControl(fixture);
    await control.add();
    await control.modes({ crossfadeMs: crossfade ? FADE_MS : 0 });
    const entries = playback.queueView().items;
    const media = new Map(
      entries.map(({ id, reference }) => [id, JSON.stringify(reference)]),
    );
    const part = (entryId: number) => {
      const entry = playback.queueView().items.find(({ id }) => id === entryId);
      const reference = media.get(entryId) ??
        JSON.stringify(entry!.reference);
      return parts[
        entries.findIndex((e) => media.get(e.id) === reference)
      ];
    };
    const repeating = edit === 'append while repeating all';
    if (repeating) await control.modes({ repeat: 'all' });
    const played: number[] = [];
    const off = fixture.fixture.notify!.subscribe(() => {
      const id = playback.playerView().current?.id;
      if (id !== undefined && played.at(-1) !== id) played.push(id);
    });
    await control.command('play');
    const at = (moment === 'after' ? 1 : 0) + (song === 'later' ? 1 : 0);
    const current = entries[at], next = entries[at + 1], last = entries[4];
    const due = moment === 'during' ? SONG_MS - FADE_MS + 50 : FADE_MS + 20;
    await timelineUntil(`edit ${moment} the fade`, () => {
      const view = playback.playerView();
      return view.current?.id === current.id && view.itemProgressMs >= due;
    });
    const runsBefore = runs.length;
    const playedBefore = played.length;
    const openedBefore = runs.reduce((n, run) => n + run.opened.length, 0);
    // Straight on the engine, in the turn which saw the moment: a slow request
    // could otherwise land after the song changed.
    const [first] = entries;
    if (edit === 'append' || repeating) await playback.queueAddSources([first]);
    if (edit === 'insert next') {
      await playback.queueAddSources([first], { where: 'next' });
    }
    if (edit === 'move later song next') {
      await playback.queueMove(last.id, 'next');
    }
    if (edit === 'remove next') await playback.queueRemove(next.id);
    if (edit === 'remove later song') await playback.queueRemove(last.id);
    if (edit === 'clear') playback.queueClear();
    if (edit === 'clear what comes next') await playback.queueClearUpcoming();
    if (edit === 'repeat one') await playback.setRepeat('single');
    if (edit === 'repeat all') await playback.setRepeat('all');
    if (edit === 'shuffle') await playback.setShuffle(true);
    if (edit === 'consume') await playback.setConsume(true);
    if (edit === 'crossfade') await playback.setCrossfade(crossfade ? 200 : 0);
    if (edit === 'add speaker' || edit === 'remove speaker') {
      const response = await fixture.fixture.json(
        '/api/v1/players/1/speakers/2',
        edit === 'add speaker' ? 'PUT' : 'DELETE',
        {},
        control.credential,
      );
      assert(response.ok, await response.text());
    }
    const queue = playback.queueView().items.map(({ id }) => id);
    for (const entry of playback.queueView().items) {
      media.set(entry.id, JSON.stringify(entry.reference));
    }
    if (edit === 'clear') {
      assertEquals((await control.current()).state, 'stopped');
      return { silenceMs: [] };
    }
    const endless = repeating || edit === 'repeat one' ||
      edit === 'repeat all';
    if (endless) {
      // Beyond the point where the unedited queue would have ended.
      const enough = () => runs.reduce((n, r) => n + r.opened.length, 0) >= 8;
      await timelineUntil('the queue keeps repeating', enough, 60000);
      await control.command('stop');
    } else {
      await timelineUntil(
        'the edited queue ends',
        () => playback.playerView().state === 'stop',
        60000,
      );
    }
    off();
    // Consume may already have dropped the current song from this queue.
    const position = queue.indexOf(current.id);
    const following = edit === 'repeat one'
      ? []
      : repeating || edit === 'repeat all'
      ? [...queue, ...queue].slice(position + 1, position + 4)
      : edit === 'consume'
      ? entries.slice(at + 1).map(({ id }) => id)
      : queue.slice(position + 1);
    assertEquals(
      played.slice(playedBefore, playedBefore + following.length),
      following,
      'the edited order plays',
    );
    if (edit === 'clear what comes next') {
      assertEquals(played.slice(playedBefore), [], 'no cleared song plays');
      const reopened = runs.slice(runsBefore).flatMap((run) => run.opened);
      assertEquals(
        reopened.filter(({ entryId }) => entryId !== current.id),
        [],
        'no cleared song is sent again',
      );
    }
    if (edit === 'repeat one') {
      const occurrences = runs.flatMap((run) => run.opened)
        .slice(openedBefore).map(({ entryId }) => entryId);
      assert(occurrences.length > 2, 'the song repeats');
      assertEquals(
        occurrences,
        occurrences.map(() => current.id),
        'only the current song repeats',
      );
    }

    const order = entries.map(({ id }) => id);
    const audio = runs.map((run, i) =>
      runAudio(
        crossfade ? run : {
          ...run,
          fades: plainBoundaries(
            run,
            // Only a replaced run can have carried songs nobody reached.
            i < runsBefore && i < runs.length - 1 && !endless ? order : [],
          ),
        },
        part,
      )
    );
    const reopened = runs[runsBefore]?.opened[0];
    if (!CHANGES_NEXT.has(edit) && reopened) {
      assert(
        reopened.entryId !== current.id,
        'an edit behind the next song leaves this fade alone',
      );
    }
    const listeners = edit === 'add speaker' || edit === 'remove speaker'
      ? [receivers[0]]
      : receivers;
    // The speaker which connects first hears a run from its first frame. A
    // slower one joins it and may miss only the start.
    const missed = audio.map(() => [] as number[]);
    const silenceMs: number[] = [];
    for (const receiver of listeners) {
      const heard = heardRuns(
        receiver.sessions.map((session) =>
          renderScheduledAudio(session, receiver.nowMs())
        ),
      );
      assertEquals(heard.length, audio.length, 'every run is heard');
      for (const [i, { pcm, fromMs, lateMs }] of heard.entries()) {
        // Reopening a song is audible. Report it; how long it takes is no test.
        if (i) silenceMs.push(Math.round(fromMs - heard[i - 1].toMs));
        const start = heardFrom(pcm, audio[i].pcm);
        assert(
          start >= 0,
          `run ${i} is exact: heard ${pcm.length / 4} of ${
            audio[i].pcm.length / 4
          } frames, starts ${JSON.stringify(audio[i].starts)}, late ${
            JSON.stringify(lateFrames(receiver.sessions, receiver.nowMs()))
          }`,
        );
        missed[i].push(start);
        const end = start + pcm.length / 4;
        const following = runs[i + 1]?.opened[0];
        if (!following) continue;
        const from = audio[i].starts.findLast((s) =>
          s.entryId === following.entryId &&
          s.frame < end + lateMs * RATE / 1000
        );
        if (!from) {
          // The queue had already ended its input: an ordinary next start.
          assertEquals(following.startMs, 0);
          assertEquals(end, audio[i].pcm.length / 4, 'the tail is heard');
          continue;
        }
        const heardMs = (end - from.frame) * 1000 / RATE;
        assert(
          following.startMs <= heardMs + lateMs + 1,
          `nothing is skipped: heard ${heardMs} ms, reopened at ` +
            `${following.startMs} ms, clock up to ${lateMs} ms late`,
        );
      }
      if (!endless) {
        assertEquals(
          missed.at(-1)!.at(-1)! + heard.at(-1)!.pcm.length / 4,
          audio.at(-1)!.pcm.length / 4,
          'the queue is heard to its end',
        );
      }
    }
    assertEquals(
      missed.map((frames) => Math.min(...frames)),
      audio.map(() => 0),
      'one speaker hears every run from its start',
    );
    return { silenceMs };
  } finally {
    await f.close();
  }
}
