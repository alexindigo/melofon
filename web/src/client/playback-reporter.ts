import type { PlaybackChannel } from '../protocol/local-playback.ts';
import { ApiError } from '../protocol/errors.ts';
import type { PlaybackState } from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import type { Clock } from './events.ts';

type Run = { songId: string; run: number; sequence: number };

export function createPlaybackReporter(api: ApiClient, clock: Clock) {
  let generation = api.generation;
  let lastRun = 0;
  let active: Run | undefined;
  let writes = Promise.resolve();
  let sending = 0;
  let cancelTick: (() => void) | undefined;

  function reset() {
    cancelTick?.();
    cancelTick = undefined;
    active = undefined;
    writes = Promise.resolve();
    generation = api.generation;
  }

  function newRun(songId: string): Run {
    lastRun = Math.max(1, clock.now(), lastRun + 1);
    return { songId, run: lastRun, sequence: 0 };
  }

  async function send(
    run: Run,
    state: PlaybackState,
    position: number,
    keepalive: boolean,
  ) {
    await api.request('/me/playback', {
      method: 'POST',
      priority: 'interactive',
      keepalive,
      body: {
        songId: run.songId,
        run: run.run,
        sequence: run.sequence++,
        state,
        positionMs: Math.max(0, Math.round(position)),
      },
    });
  }

  function queue(
    run: Run,
    state: PlaybackState,
    position: number,
    keepalive = false,
  ): Promise<void> {
    const at = generation;
    async function report() {
      if (at !== api.generation) return;
      sending++;
      try {
        await send(run, state, position, keepalive);
      } catch (error) {
        if (
          state !== 'stopped' && active === run && at === api.generation &&
          error instanceof ApiError && error.code === 'playback_conflict'
        ) {
          Object.assign(run, newRun(run.songId));
          await send(run, state, position, false);
        }
      } finally {
        sending--;
      }
    }
    if (keepalive && sending) return report().catch(() => {});
    return writes = writes.then(report).catch(() => {});
  }

  function stop(position: number, keepalive = false): Promise<void> {
    cancelTick?.();
    cancelTick = undefined;
    const run = active;
    active = undefined;
    return run ? queue(run, 'stopped', position, keepalive) : writes;
  }

  function report(
    songId: string,
    state: Exclude<PlaybackState, 'stopped'>,
    position: () => number,
  ) {
    if (generation !== api.generation) reset();
    if (active?.songId !== songId) {
      if (active) void stop(position());
      active = newRun(songId);
    }
    const run = active;
    cancelTick?.();
    cancelTick = undefined;
    if (state === 'playing') schedule();
    function schedule() {
      cancelTick = clock.after(30_000, () => {
        void queue(run, 'playing', position());
        schedule();
      });
    }
    return queue(run, state, position());
  }

  return { report, stop, reset };
}

// A playing incumbent answers new claimants; simultaneous claims settle by
// a deterministic ID order. Reassert against delayed competing messages, so
// a tab that fell behind cannot retain sound or reporting after losing.
export function createPlaybackLeadership(
  channel: PlaybackChannel,
  id: string,
  clock: Clock,
  onLost: () => void,
) {
  let state: 'idle' | 'claiming' | 'held' = 'idle';
  let claim: ReturnType<typeof Promise.withResolvers<boolean>> | undefined;
  let cancel: (() => void) | undefined;
  function post(kind: 'claim' | 'held') {
    channel.post({ kind, id });
  }

  function release() {
    state = 'idle';
    cancel?.();
    claim?.resolve(false);
    claim = undefined;
  }

  const unlisten = channel.listen((value) => {
    if (state === 'idle' || !value || typeof value !== 'object') return;
    const { kind, id: other } = value as { kind?: unknown; id?: unknown };
    if (typeof other !== 'string' || other === id) return;
    if (kind === 'held' && (state === 'claiming' || other < id)) {
      const held = state === 'held';
      release();
      if (held) onLost();
    } else if (kind === 'claim' && state === 'held') post('held');
    else if (kind === 'claim' && state === 'claiming') {
      if (other < id) release();
      else post('claim');
    } else if (kind === 'held' && state === 'held') post('held');
  });

  function acquire(): Promise<boolean> {
    if (state === 'held') return Promise.resolve(true);
    if (claim) return claim.promise;
    state = 'claiming';
    const requested = claim = Promise.withResolvers<boolean>();
    cancel = clock.after(150, () => {
      state = 'held';
      claim = undefined;
      post('held');
      requested.resolve(true);
    });
    post('claim');
    return requested.promise;
  }

  return {
    acquire,
    release,
    get held() {
      return state === 'held';
    },
    close() {
      release();
      unlisten();
      channel.close();
    },
  };
}

// Local audio and video share one tab election. A late claim cannot displace
// a newer source intent, and only the owner can release the held election.
export function createPlaybackFocus(
  leadership: Pick<
    ReturnType<typeof createPlaybackLeadership>,
    'acquire' | 'release' | 'held'
  >,
) {
  type Owner = { lost(): void };
  let active: Owner | undefined;
  let pending: { owner: Owner } | undefined;

  function idle() {
    if (!active && !pending) leadership.release();
  }

  function source(lost: () => void) {
    const owner = { lost };
    return {
      async acquire(current: () => boolean) {
        const ticket = pending = { owner };
        const held = await leadership.acquire();
        if (pending !== ticket) return false;
        pending = undefined;
        if (!held || !leadership.held || !current()) {
          idle();
          return false;
        }
        const previous = active;
        active = owner;
        if (previous !== owner) previous?.lost();
        return true;
      },
      release() {
        if (pending?.owner === owner) pending = undefined;
        if (active === owner) active = undefined;
        idle();
      },
      get held() {
        return active === owner && leadership.held;
      },
    };
  }

  return {
    source,
    lose() {
      const previous = active;
      active = undefined;
      pending = undefined;
      previous?.lost();
    },
  };
}
