import type { Episode, PodcastProgress } from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import type { Clock, EventBus } from './events.ts';

export type EpisodeProgressBody = { positionMs: number } | {
  isPlayed: boolean;
};
type Body = EpisodeProgressBody;
interface Fact {
  readonly id: string;
  readonly body: Body;
  readonly generation: number;
  readonly lifetime: AbortController;
  floor: number;
  failed: boolean;
  acknowledged?: PodcastProgress;
  competing: boolean;
  /** Older saves of this page which were ended. The server may have them. */
  ended: Body[];
  ownRows: PodcastProgress[];
  observations: PodcastProgress[];
  place: Pick<PodcastProgress, 'positionMs' | 'isPlayed'>;
  authority: 'pending-position' | 'explicit-mark' | 'server';
  receipt?: {
    resolve(progress: PodcastProgress): void;
    reject(error: unknown): void;
  };
}
interface Attempt {
  readonly fact: Fact;
  readonly keepalive: boolean;
  readonly controller: AbortController;
  readonly completion: Promise<void>;
}

export interface EpisodeProgressRun {
  playing(): void;
  pause(): void;
  seek(positionMs: number): void;
  /** Sought, but the audio is still starting. Saved once it plays or the page
   * is left, whichever comes first. */
  sought(): void;
  takeover(): void;
  end(): void;
}

function snapshotMilliseconds(value: number) {
  return Math.max(0, Math.trunc(value));
}

function sameProgress(a: PodcastProgress, b: PodcastProgress) {
  return a.positionMs === b.positionMs && a.isPlayed === b.isPlayed &&
    a.changedAtMs === b.changedAtMs;
}

function compatibleProgress(body: Body, progress: PodcastProgress) {
  return 'positionMs' in body
    ? body.positionMs === progress.positionMs
    : body.isPlayed === progress.isPlayed;
}

/** Private place and its write lane. Playback supplies facts, not save policy. */
export function createEpisodeProgress(ports: {
  api: ApiClient;
  clock: Clock;
  events: Pick<EventBus, 'onReconnect' | 'onChanged'>;
  enabled(): boolean;
  active(): boolean;
  clockOffsetMs(): number;
  read(id: string, signal: AbortSignal): Promise<Episode>;
  revalidate(id: string, signal: AbortSignal): Promise<Episode>;
  publish?(id: string, progress: PodcastProgress): void;
}) {
  let lifetime = new AbortController();
  let generation = ports.api.generation;
  const latest = new Map<string, Fact>();
  const waiting = new Map<string, Fact>();
  const attempts = new Set<Attempt>();
  const floors = new Map<string, number>();
  const validations = new Map<
    string,
    { fact: Fact; controller: AbortController }
  >();
  let closed = false;
  let closeCompletion: Promise<void> | undefined;
  let current:
    | {
      checkpoint(defer?: boolean): void;
      manual(id: string): void;
    }
    | undefined;
  let cancelTimer: (() => void) | undefined;

  function available() {
    const value = ports.enabled() && ports.active();
    if (!value || generation !== ports.api.generation) reset();
    return value;
  }
  function settleReceipt(
    fact: Fact,
    outcome: { progress: PodcastProgress } | { error: unknown },
  ) {
    const receipt = fact.receipt;
    fact.receipt = undefined;
    if ('progress' in outcome) receipt?.resolve(outcome.progress);
    else receipt?.reject(outcome.error);
  }
  function retire(fact: Fact, replacing = false) {
    cancelValidation(fact);
    settleReceipt(fact, {
      error: new DOMException('Session changed', 'AbortError'),
    });
    fact.failed = false;
    fact.observations = [];
    fact.ownRows = [];
    if (!replacing && waiting.get(fact.id) === fact) waiting.delete(fact.id);
    if (latest.get(fact.id) === fact) latest.delete(fact.id);
  }
  function applies(fact: Fact) {
    return available() && fact.lifetime === lifetime &&
      fact.generation === ports.api.generation && !lifetime.signal.aborted;
  }
  function serverNow() {
    return ports.clock.now() + ports.clockOffsetMs();
  }
  function cancelValidation(fact: Fact) {
    const operation = validations.get(fact.id);
    if (operation?.fact !== fact) return;
    validations.delete(fact.id);
    operation.controller.abort();
  }
  function submitted(fact: Fact) {
    return [...attempts].some((attempt) => attempt.fact === fact);
  }
  function ownFloor(fact: Fact, progress: PodcastProgress) {
    if (progress.changedAtMs < fact.floor) return;
    if (progress.changedAtMs > fact.floor) fact.ownRows = [];
    fact.floor = progress.changedAtMs;
    if (!fact.ownRows.some((row) => sameProgress(row, progress))) {
      fact.ownRows.push(progress);
    }
  }
  function classifyObservation(
    fact: Fact,
    progress: PodcastProgress,
    receipt?: PodcastProgress,
    settling?: Attempt,
  ): 'own' | 'ended' | 'pending' | 'competing' | 'older' {
    if (
      (receipt && sameProgress(receipt, progress)) ||
      fact.ownRows.some((row) => sameProgress(row, progress))
    ) return 'own';
    if (progress.changedAtMs < fact.floor) return 'older';
    if (fact.ended.some((body) => compatibleProgress(body, progress))) {
      return 'ended';
    }
    if (
      [...attempts].some((attempt) =>
        attempt !== settling && attempt.fact.id === fact.id &&
        compatibleProgress(attempt.fact.body, progress)
      )
    ) return 'pending';
    return progress.changedAtMs > fact.floor ||
        (progress.changedAtMs === fact.floor && fact.ownRows.length > 0)
      ? 'competing'
      : 'older';
  }
  function resolveObservation(
    fact: Fact,
    progress: PodcastProgress,
    receipt?: PodcastProgress,
    settling?: Attempt,
  ) {
    const kind = classifyObservation(fact, progress, receipt, settling);
    if (kind === 'ended') ownFloor(fact, progress);
    else if (kind === 'pending') {
      if (!fact.observations.some((row) => sameProgress(row, progress))) {
        fact.observations.push(progress);
      }
    } else if (kind === 'competing') {
      fact.competing = true;
      fact.observations = [];
      if (waiting.get(fact.id) === fact) waiting.delete(fact.id);
      if (!submitted(fact)) retire(fact);
    }
    return kind;
  }
  function resolveAttribution(attempt: Attempt, receipt?: PodcastProgress) {
    const fact = latest.get(attempt.fact.id);
    if (!fact || fact.competing) return;
    const pending = fact.observations;
    fact.observations = [];
    // Resolve exact content before an older own ACK can raise a newer floor.
    for (const row of pending) {
      resolveObservation(fact, row, receipt, attempt);
      if (fact.competing) return;
    }
    if (receipt && latest.get(fact.id) === fact) ownFloor(fact, receipt);
  }
  function observe(id: string, progress: PodcastProgress | null) {
    if (!available() || !progress) return;
    const changedAt = progress.changedAtMs;
    floors.set(id, Math.max(floors.get(id) ?? -Infinity, changedAt));
    const fact = latest.get(id);
    if (fact && !fact.competing) resolveObservation(fact, progress);
  }
  function validate(fact: Fact) {
    if (closed || !applies(fact) || validations.has(fact.id)) return;
    const operation = {
      fact,
      controller: new AbortController(),
    };
    validations.set(fact.id, operation);
    const signal = AbortSignal.any([
      lifetime.signal,
      operation.controller.signal,
    ]);
    function currentValidation() {
      return !closed && !signal.aborted &&
        validations.get(fact.id) === operation &&
        latest.get(fact.id) === fact && applies(fact);
    }
    async function run() {
      try {
        // The shared point reader owns dirty invalidations, including leased
        // IDs, so this joins its fresh follow-up rather than accepting an old
        // response or issuing a duplicate visible/event GET.
        const row = await ports.revalidate(fact.id, signal);
        if (!currentValidation()) return;
        observe(row.id, row.progress ?? null);
        if (!currentValidation() || !fact.failed) return;
        fact.failed = false;
        waiting.set(fact.id, fact);
      } catch {
        // A failed read supplies no freshness knowledge and admits no retry.
        if (currentValidation()) {
          fact.failed = true;
          if (waiting.get(fact.id) === fact) waiting.delete(fact.id);
        }
      } finally {
        if (validations.get(fact.id) === operation) {
          validations.delete(fact.id);
          drain();
        }
      }
    }
    void run();
  }
  function revalidateRetained(
    ids: readonly string[] | '*',
    failedOnly = false,
  ) {
    if (closed || !available()) return;
    for (const fact of latest.values()) {
      if (
        (fact.failed || (!failedOnly && waiting.get(fact.id) === fact)) &&
        (ids === '*' || ids.includes(fact.id))
      ) validate(fact);
    }
  }
  ports.events.onReconnect(() => revalidateRetained('*', true));
  ports.events.onChanged((changes) => {
    const change = changes['podcast-progress'];
    if (change) revalidateRetained(change.ids);
  });
  function localPosition(fact: Fact, durationMs: number | null) {
    if (fact.place.isPlayed) return 0;
    const position = fact.place.positionMs;
    if (fact.authority !== 'pending-position') return position;
    return durationMs &&
        durationMs - position <= Math.min(60000, durationMs * 0.05)
      ? 0
      : position;
  }
  /** The server keeps the place which arrives last, and a page that is left
   * cannot wait for its earlier request. Marks and places build on each other:
   * a mark neither ends a request nor is ended. */
  function endOlderSaves(fact: Fact) {
    if (!('positionMs' in fact.body)) return;
    for (const attempt of attempts) {
      const older = attempt.fact;
      if (older === fact || older.id !== fact.id) continue;
      if (!('positionMs' in older.body)) continue;
      fact.ended.push(older.body);
      attempt.controller.abort(
        new DOMException('A newer place replaced this one', 'AbortError'),
      );
    }
  }
  function submit(fact: Fact, keepalive = false): Promise<void> {
    if (!applies(fact)) {
      retire(fact);
      return Promise.resolve();
    }
    endOlderSaves(fact);
    const completion = Promise.withResolvers<void>();
    const controller = new AbortController();
    const attempt: Attempt = {
      fact,
      keepalive,
      controller,
      completion: completion.promise,
    };
    attempts.add(attempt);
    async function deliver() {
      try {
        const { data } = await ports.api.request<{ progress: PodcastProgress }>(
          `/podcast-episodes/${encodeURIComponent(fact.id)}/progress`,
          {
            method: 'PUT',
            body: fact.body,
            keepalive,
            signal: AbortSignal.any([
              fact.lifetime.signal,
              controller.signal,
            ]),
            priority: 'background',
          },
        );
        if (!applies(fact)) {
          retire(fact);
          return;
        }
        // An older own write is not an authoritative competing place. Its
        // receipt establishes a server-time floor for the newer local fact.
        resolveAttribution(attempt, data.progress);
        fact.failed = false;
        if (
          !fact.acknowledged ||
          data.progress.changedAtMs >= fact.acknowledged.changedAtMs
        ) {
          fact.acknowledged = data.progress;
          if (latest.get(fact.id) === fact && !fact.competing) {
            fact.place = data.progress;
            fact.authority = 'server';
          }
        }
        ports.publish?.(fact.id, data.progress);
        settleReceipt(fact, { progress: data.progress });
      } catch (error) {
        if (applies(fact)) {
          resolveAttribution(attempt);
          const another = [...attempts].some((other) =>
            other !== attempt && other.fact === fact
          );
          if (!fact.acknowledged && !another) {
            if (fact.competing) retire(fact);
            else fact.failed = true;
            settleReceipt(fact, { error });
          }
        }
        // Playback owns errors. Failed history needs server freshness knowledge
        // before retry, never a timer or close promotion.
      } finally {
        attempts.delete(attempt);
        completion.resolve();
        drain();
      }
    }
    void deliver();
    return completion.promise;
  }
  function eligible(fact: Fact) {
    return !fact.failed && !fact.competing && !fact.acknowledged &&
      !validations.has(fact.id);
  }
  /** One request at a time, so that saves arrive in their order. */
  function drain() {
    if (!available() || attempts.size) return;
    const fact = [...waiting.values()].find(eligible);
    if (!fact) return;
    waiting.delete(fact.id);
    if (!applies(fact)) {
      retire(fact);
      return drain();
    }
    void submit(fact);
  }
  /** The page may not live on: send the newest fact of every episode now, next
   * to unanswered requests. Only a closing page repeats an ordinary request,
   * which would end with it. */
  function leave(closing: boolean): Promise<void> {
    current?.checkpoint(true);
    const deliveries = [...latest.values()].filter(eligible).map((fact) => {
      const pending = [...attempts].filter((attempt) =>
        attempt.fact === fact && (attempt.keepalive || !closing)
      );
      if (!pending.length) {
        waiting.delete(fact.id);
        return submit(fact, true);
      }
      return Promise.all(pending.map((attempt) => attempt.completion));
    });
    const completion = Promise.all(deliveries).then(() => {});
    if (closing) {
      closed = true;
      closeCompletion = completion;
      current = undefined;
    }
    return completion;
  }
  /** Ends what `leave` closed: the page came back, or sign-out failed. */
  function reopen() {
    if (!available() || !closed) return;
    closed = false;
    closeCompletion = undefined;
    // Reconnect or private changes may have arrived while the page was closed.
    revalidateRetained('*', true);
  }
  function capture(
    id: string,
    body: Body,
    defer: boolean,
    place?: Fact['place'],
    receipt?: Fact['receipt'],
  ) {
    const previous = latest.get(id);
    if (previous) cancelValidation(previous);
    const fact: Fact = {
      id,
      body,
      generation: ports.api.generation,
      lifetime,
      floor: Math.max(
        serverNow(),
        previous?.floor ?? -Infinity,
        floors.get(id) ?? -Infinity,
      ),
      failed: false,
      competing: false,
      // Once a later save has arrived, they do not matter any more.
      ended: previous && !previous.acknowledged ? [...previous.ended] : [],
      ownRows: [],
      observations: [],
      authority: 'isPlayed' in body ? 'explicit-mark' : 'pending-position',
      place: place ??
        ('positionMs' in body
          ? { positionMs: body.positionMs, isPlayed: false }
          : {
            positionMs: previous?.place.positionMs ?? 0,
            isPlayed: body.isPlayed,
          }),
      receipt,
    };
    if (previous && previous.floor === fact.floor) {
      fact.ownRows = [...previous.ownRows];
      fact.observations = [...previous.observations];
    }
    const replaced = waiting.get(id);
    if (replaced) retire(replaced, true);
    latest.set(id, fact);
    // Map.set preserves the original insertion slot when coalescing an episode.
    waiting.set(id, fact);
    if (!defer) drain();
    return fact;
  }
  function mutate(
    episode: Episode,
    body: EpisodeProgressBody,
  ): Promise<PodcastProgress> {
    if (!available()) {
      return Promise.reject(new Error('Podcast management is unavailable.'));
    }
    // A manual intent supersedes older unsaved movement, without changing audio.
    // Only actual movement after this admission can produce a later checkpoint.
    current?.manual(episode.id);
    const previous = latest.get(episode.id)?.place ?? episode.progress ??
      { positionMs: 0, isPlayed: false };
    const place = 'positionMs' in body
      ? { positionMs: body.positionMs, isPlayed: false }
      : { positionMs: previous.positionMs, isPlayed: body.isPlayed };
    const receipt = Promise.withResolvers<PodcastProgress>();
    capture(episode.id, body, false, place, receipt);
    // Replace this intent's old fact before checking other retained history.
    reopen();
    return receipt.promise;
  }
  async function prepare(
    episode: Episode,
    signal: AbortSignal,
    fresh = false,
  ) {
    if (!available()) return { episode, positionMs: 0 };
    const at = lifetime;
    const generation = ports.api.generation;
    const combined = AbortSignal.any([signal, at.signal]);
    const row = fresh ? episode : await ports.read(episode.id, combined);
    if (
      combined.aborted || at !== lifetime ||
      generation !== ports.api.generation || !available()
    ) throw new DOMException('Session changed', 'AbortError');
    observe(row.id, row.progress ?? null);
    const fact = latest.get(row.id);
    if (fact && applies(fact) && !fact.competing) {
      return {
        episode: row,
        positionMs: localPosition(fact, row.durationMs),
      };
    }
    return {
      episode: row,
      positionMs: row.progress && !row.progress.isPlayed
        ? row.progress.positionMs
        : 0,
    };
  }
  function start(
    episode: Episode,
    baseline: number,
    position: () => number,
  ): EpisodeProgressRun {
    reopen();
    cancelTimer?.();
    cancelTimer = undefined;
    const at = lifetime;
    const generation = ports.api.generation;
    let saved = snapshotMilliseconds(baseline);
    let sought = false;
    let playing = false;
    let retired = false;
    function currentPosition() {
      return snapshotMilliseconds(position());
    }
    function manual(id: string) {
      if (id !== episode.id || !owns()) return;
      saved = currentPosition();
      sought = false;
    }
    const run = { checkpoint, manual };
    current = run;
    function owns() {
      return available() && !retired && current === run &&
        at === lifetime && generation === ports.api.generation;
    }
    function checkpoint(defer = false) {
      if (!owns() || (!playing && !sought)) return;
      const value = currentPosition();
      if (value === saved && !sought) return;
      saved = value;
      sought = false;
      capture(episode.id, { positionMs: value }, defer);
    }
    function schedule() {
      cancelTimer?.();
      cancelTimer = undefined;
      if (!owns() || !playing) return;
      cancelTimer = ports.clock.after(15000, () => {
        checkpoint();
        drain();
        schedule();
      });
    }
    function pause() {
      if (!owns()) return;
      checkpoint();
      playing = false;
      cancelTimer?.();
      cancelTimer = undefined;
    }
    return {
      playing() {
        if (!owns()) return;
        // Loading a paused transcode can round its offset. Restoration itself
        // is not new movement; later audible progress or explicit seek is.
        if (!playing && !sought) saved = currentPosition();
        playing = true;
        if (sought) checkpoint();
        schedule();
      },
      pause,
      seek(_value) {
        if (!owns()) return;
        sought = true;
        checkpoint();
      },
      sought() {
        if (owns()) sought = true;
      },
      takeover() {
        if (!owns()) return;
        pause();
        retired = true;
        current = undefined;
      },
      end() {
        if (!owns()) return;
        cancelTimer?.();
        cancelTimer = undefined;
        capture(episode.id, { isPlayed: true }, false);
        retired = true;
        current = undefined;
      },
    };
  }
  function reset() {
    for (
      const fact of new Set([
        ...latest.values(),
        ...[...attempts].map((attempt) => attempt.fact),
      ])
    ) retire(fact);
    lifetime.abort();
    attempts.clear();
    lifetime = new AbortController();
    generation = ports.api.generation;
    cancelTimer?.();
    cancelTimer = undefined;
    current = undefined;
    latest.clear();
    waiting.clear();
    floors.clear();
    for (const operation of validations.values()) operation.controller.abort();
    validations.clear();
    closed = false;
    closeCompletion = undefined;
  }
  function close(): Promise<void> {
    if (!available()) return Promise.resolve();
    if (closeCompletion) return closeCompletion;
    // Before cancellation: aborting a check is not freshness evidence.
    const completion = leave(true);
    for (const fact of latest.values()) {
      if (!submitted(fact)) {
        settleReceipt(fact, {
          error: new DOMException('Session changed', 'AbortError'),
        });
      }
    }
    for (const { fact, controller } of validations.values()) {
      // A canceled check leaves even a previously waiting fact uncertain.
      if (!fact.acknowledged && !fact.competing) fact.failed = true;
      controller.abort();
    }
    validations.clear();
    cancelTimer?.();
    cancelTimer = undefined;
    waiting.clear();
    return completion;
  }
  return {
    prepare,
    start,
    mutate,
    observe,
    hidden() {
      if (available()) void leave(false);
    },
    close,
    reset,
  };
}
