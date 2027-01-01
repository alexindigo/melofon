// One bounded, ordered reader per transport epoch. Core chooses every successor;
// a completed decoder releases input, not the playing cursor or its sink gate.
import { createOperationScope } from './operations.ts';
import type {
  NextSource,
  Playback,
  PlaybackRead,
  SuccessorRefusal,
} from './playback.ts';
import {
  mayPrepareAgain,
  type PreparationState,
} from './playback-source-plan.ts';
import type { PlaybackSource } from './player.ts';
import type { PlaybackSources } from './playback-source.ts';
import {
  crossfades,
  endsNaturally,
  queueDisplay,
  queueDuration,
  type QueueEntry,
  type QueueMedia,
  type SourceMetadata,
} from './queue-source.ts';
import { pcmOrigin } from './pcm-origin.ts';
import {
  reachedSourceEnd,
  type TimelineSource,
  type TimelineWriter,
} from './playback-timeline.ts';
import type { PlaybackPcm } from './playback-source.ts';
import { createPlaybackHead } from './playback-head.ts';
import {
  createTailHold,
  crossfadePlan,
  type CrossfadeRecord,
  mixCrossfade,
} from './playback-mix.ts';
import { createSongWaits, type SongWaitObserver } from './song-wait.ts';

export function createPlaybackReader(deps: {
  playback: Playback;
  sources: PlaybackSources;
  sink: TimelineWriter;
  streamId: bigint;
  epoch: bigint;
  initial: PlaybackRead;
  current(): boolean;
  segment(): bigint;
  mapping(source: PlaybackSource, mapping: TimelineSource): void;
  admitted(): void;
  inputObserved?(
    phase: 'first' | 'end',
    read: PlaybackRead,
    bytes: number,
  ): void;
  /** Requested natural-boundary overlap; read for each unsubmitted chunk and
   * again before committing a boundary. Absent means 0. */
  crossfadeFrames?(): bigint;
  crossfadeObserved?(record: CrossfadeRecord): void;
  /** Optional observer/barrier at the reader's incoming-head wait. */
  crossfadeWaiting?(
    outgoingEntryId: number,
    incomingEntryId: number,
  ): void | Promise<void>;
  /** Conservative monotonic deadline derived from currently queued sink input,
   * not an extra fade wait. Absent means the outgoing tail must be supplied now. */
  inputWindow?(sources: readonly TimelineSource[]): Promise<number>;
  /** Told about songs which are due and cannot start. */
  songWaits?: SongWaitObserver;
  transportFailed(error: unknown): void;
  contentFailed(entry: QueueEntry, error: unknown): void;
  sourceCleanupFailed(entry: QueueEntry, error: unknown): void;
  retirementFailed(error: unknown): void;
}) {
  const { playback, sink, epoch } = deps;
  const operations = createOperationScope('Playback reader');
  const controller = new AbortController();
  const waits = createSongWaits<PlaybackSource>(
    deps.songWaits ?? { waiting() {}, over() {} },
  );
  const transportFailed = (error: unknown) => {
    waits.outputFailed();
    deps.transportFailed(error);
  };
  const mappings = new Map<PlaybackSource, TimelineSource>();
  const acceptedMappings = new WeakSet<TimelineSource>();
  type Metadata = Parameters<TimelineWriter['metadata']>[0];
  const metadataWrites = new WeakMap<
    PlaybackSource,
    { media: QueueMedia; pending: Metadata[] }
  >();
  const leases = new Set<PlaybackSource>([deps.initial.source]);
  // Incoming heads already mixed into the previous source's native frames.
  const heads = new WeakMap<PlaybackSource, bigint>();
  const publications = new Map<
    PlaybackSource,
    ReturnType<typeof Promise.withResolvers<void>>
  >();
  let drained = false;
  let continuous = false;
  let acceptedInput = 0n;
  const live = () => !controller.signal.aborted && deps.current();
  const owns = (source: PlaybackSource) => live() && !source.signal.aborted;
  const queueMetadata = (
    source: PlaybackSource,
    mapping: TimelineSource,
    frame: bigint,
    facts?: SourceMetadata,
  ) => {
    const state = metadataWrites.get(source)!;
    const head = heads.get(source) ?? 0n;
    frame = frame > head ? frame - head : 0n;
    if (facts && state.media.facts.kind === 'web') {
      state.media = {
        ...state.media,
        facts: { ...state.media.facts, ...facts },
      } as QueueMedia;
    }
    const display = queueDisplay(state.media);
    const marker: Metadata = {
      epoch,
      source: mapping.source,
      sourceFrame: frame,
      originFrame: mapping.originFrame + head,
      durationFrames: pcmOrigin({ startMs: queueDuration(state.media) ?? 0 }),
      title: state.media.facts.kind === 'web'
        ? state.media.facts.streamTitle ?? display.title ?? ''
        : display.title ?? '',
      artist: display.artistName ?? '',
    };
    if (state.pending.at(-1)?.sourceFrame === frame) {
      state.pending[state.pending.length - 1] = marker;
    } else state.pending.push(marker);
  };
  // Native frames of an overlapped source start after its head; pending
  // decoder-frame markers move with it, keeping the latest facts per frame.
  const overlap = (
    source: PlaybackSource,
    mapping: TimelineSource,
    frames: bigint,
  ) => {
    heads.set(source, frames);
    const state = metadataWrites.get(source)!;
    const pending = state.pending.splice(0);
    for (const marker of pending) {
      const moved = {
        ...marker,
        sourceFrame: marker.sourceFrame > frames
          ? marker.sourceFrame - frames
          : 0n,
        originFrame: mapping.originFrame + frames,
      };
      if (state.pending.at(-1)?.sourceFrame === moved.sourceFrame) {
        state.pending[state.pending.length - 1] = moved;
      } else state.pending.push(moved);
    }
  };
  // Native errors retain their transport owner even when they race decoder EOF.
  // A drain/seal/append rejection must never enter catalog content-failure policy.
  class TransportFailure extends Error {}
  const transport = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (cause) {
      throw new TransportFailure('Playback transport failed', { cause });
    }
  };
  const inputWindow = () =>
    deps.inputWindow
      ? transport(() => deps.inputWindow!([...mappings.values()]))
      : Promise.resolve(0);
  const wait = (ms: number, source?: PlaybackSource) =>
    new Promise<void>((resolve) => {
      const signal = source
        ? AbortSignal.any([controller.signal, source.signal])
        : controller.signal;
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
      if (signal.aborted) done();
    });
  const bind = (read: PlaybackRead, after?: PlaybackSource) => {
    const source = read.source;
    const mapping = playback.bindSource(source, deps.streamId, epoch);
    if (!mapping) return null;
    leases.add(source);
    if (read.entry.reference.kind === 'song') {
      waits.expect(source, read.entry.reference.id, after);
    }
    mappings.set(source, mapping);
    metadataWrites.set(source, { media: read.entry, pending: [] });
    queueMetadata(source, mapping, 0n);
    const publication = Promise.withResolvers<void>();
    publications.set(source, publication);
    source.signal.addEventListener('abort', () => publication.resolve(), {
      once: true,
    });
    deps.mapping(source, mapping);
    void operations.run(async () => {
      while (owns(source)) {
        if (playback.sourcePlanView().playing === source) {
          const progress = await sink.progress(epoch, mapping.source);
          if (progress && owns(source)) {
            playback.sourceProgress(source, progress);
          }
        }
        await wait(25, source);
      }
    }).catch((error) => {
      if (owns(source)) transportFailed(error);
    });
    return mapping;
  };
  type Input = {
    pcm: PlaybackPcm;
    head: IteratorResult<Uint8Array>;
    ready: Uint8Array;
    prefetch?: ReturnType<typeof createPlaybackHead>;
  };
  const acquire = (read: PlaybackRead): Promise<Input | null> =>
    operations.run(async () => {
      const pcm = await deps.sources.open(read.entry, {
        signal: read.source.signal,
        startMs: read.source.startMs,
        onMetadata: (metadata, sourceFrame) => {
          if (owns(read.source)) {
            const mapping = mappings.get(read.source)!;
            queueMetadata(read.source, mapping, sourceFrame, metadata);
            playback.reportSourceMetadata(read.source, metadata, sourceFrame);
          }
        },
        retry: (reason, signal) =>
          playback.retrySource(read.source, reason, signal),
      });
      if (!pcm) throw new Error('No decodable audio');
      waits.needs(read.source, 'read');
      void operations.run(() => pcm.completion);
      if (!owns(read.source)) {
        await pcm.return();
        return null;
      }
      // At most one decoded head is retained outside the bounded native ingress.
      try {
        const head = await pcm.next();
        waits.needs(read.source, 'first_sound');
        return { pcm, head, ready: new Uint8Array(0) };
      } catch (error) {
        await pcm.return();
        throw error;
      }
    });
  type Acquired = Awaited<ReturnType<typeof acquire>>;
  const releaseInput = async (pcm: NonNullable<Acquired>['pcm']) => {
    try {
      await pcm.return();
    } finally {
      await pcm.completion;
    }
  };
  type Successor =
    | {
      status: 'read';
      read: PlaybackRead;
      mapping: TimelineSource;
      input: Acquired;
    }
    /** Preparation failed: the queue owns this failure at the due boundary. */
    | { status: 'failed'; error: unknown }
    | { status: 'end' }
    | { status: 'unavailable'; reason: SuccessorRefusal }
    /** This reader no longer owns the outgoing source. */
    | { status: 'closed' };
  // The state each source's successor was last prepared in. Every attempt goes
  // through `future`, so none is repeated until that state has changed.
  const attempts = new WeakMap<PlaybackSource, PreparationState>();
  const mayPrepareAfter = (after: PlaybackSource) =>
    mayPrepareAgain(attempts.get(after), playback.preparationState(after));
  const future = (after: PlaybackSource): Promise<Successor> =>
    operations.run(async () => {
      while (owns(after)) {
        const state = playback.preparationState(after);
        if (!mayPrepareAgain(attempts.get(after), state)) {
          return { status: 'unavailable', reason: 'superseded' };
        }
        attempts.set(after, state);
        let next: NextSource;
        try {
          next = await playback.prepareNextSource(after);
        } catch (error) {
          if (!owns(after)) return { status: 'closed' };
          if (
            error instanceof Error && 'code' in error &&
            error.code === 'playback_cancelled'
          ) continue;
          // Preparation has its own retained failure. The due transition applies
          // existing source policy after A's native completion, never at read EOF.
          return { status: 'failed', error };
        }
        if (!live()) return { status: 'closed' };
        if (next.status !== 'read') return next;
        const { read } = next;
        if (!playback.admitSource(read)) continue;
        continuous = true;
        const mapping = bind(read, after);
        if (!mapping) return { status: 'unavailable', reason: 'superseded' };
        try {
          const input = await acquire(read);
          if (input && crossfades(read.entry)) {
            prefetch(input, requestedFrames());
          }
          return { status: 'read', read, mapping, input };
        } catch {
          if (owns(read.source)) {
            waits.failed(read.source);
            playback.reportSourceOutcome(read.source, 'decode-error');
          }
          return { status: 'read', read, mapping, input: null };
        }
      }
      return { status: 'closed' };
    });
  const discard = async (next: Extract<Successor, { status: 'read' }>) => {
    try {
      if (next.input) await releaseInput(next.input.pcm);
    } catch (error) {
      deps.sourceCleanupFailed(next.read.entry, error);
    }
  };
  const observeCompletion = (
    source: PlaybackSource,
    mapping: TimelineSource,
    target: bigint,
    filledUp: boolean,
  ) => {
    let key = { epoch, source: mapping.source, target, revision: 1n };
    const revisions = [key];
    void operations.run(async () => {
      try {
        let completion = await sink.waitCompletion(key);
        if (!owns(source)) return;
        while (completion.status === 'failed' && owns(source)) {
          const exclude = playback.reviseSourceCompletion(source, completion);
          if (!exclude) break;
          key = await sink.reviseCompletion(key, exclude);
          revisions.push(key);
          completion = await sink.waitCompletion(key);
        }
        if (!owns(source)) return;
        if (!reachedSourceEnd(completion)) {
          throw new Error(`Source completion failed: ${completion.status}`);
        }
        waits.ended(
          source,
          filledUp ? playback.sourceCompatibilityRemaining(source) : 0,
        );
        // Native completion is a fact, but publication must also follow the
        // reader's handoff/end decision. In particular compatibility silence
        // must finish before final retirement can destroy its observations.
        await publications.get(source)!.promise;
        if (!owns(source)) return;
        await sink.waitCompletion(key);
        const progress = await sink.progress(epoch, mapping.source);
        if (progress && owns(source)) playback.sourceProgress(source, progress);
        await playback.completeSource(source, completion);
      } catch (error) {
        if (owns(source)) transportFailed(error);
      } finally {
        try {
          for (const revision of revisions) {
            await sink.waitCompletion(revision);
            await sink.ackCompletion(revision);
          }
        } catch (error) {
          deps.retirementFailed(error);
        }
        mappings.delete(source);
        publications.delete(source);
        leases.delete(source);
      }
    });
  };
  type Body = {
    read: PlaybackRead;
    mapping: TimelineSource;
    /** Bytes natively accepted for this source, excluding any overlapped head. */
    written: number;
    hold: ReturnType<typeof createTailHold>;
    committed?: () => void;
  };
  function needsCompatibility(body: Body) {
    const { source, entry } = body.read;
    const decoded = (heads.get(source) ?? 0n) + BigInt(body.written / 4) +
      body.hold.frames;
    return entry.facts.kind === 'song' &&
      Math.round(Number(decoded) * 1000 / 44100) + source.startMs <
        (queueDuration(entry) ?? 0);
  }
  // Append one range under its source until fully accepted. A decoder chunk
  // reports exact native acceptance; held or pre-copied ranges were already
  // taken from the decoder.
  const append = async (
    body: Body,
    data: Uint8Array,
    decoder?: { pcm: PlaybackPcm; chunk: Uint8Array },
  ) => {
    const { read: { source }, mapping } = body;
    const segment = deps.segment();
    let offset = 0;
    while (offset < data.length && owns(source)) {
      const settled = playback.beginSourceInput(source);
      if (!settled) return false;
      try {
        deps.admitted();
        const receipt = await transport(() =>
          sink.appendSource({
            epoch,
            source: mapping.source,
            segment,
            pcm: data.subarray(offset),
          })
        );
        const accepted = Number(receipt.acceptedFrames) * 4;
        acceptedInput += receipt.acceptedFrames;
        if (accepted) acceptedMappings.add(mapping);
        if (owns(source) && decoder) {
          decoder.pcm.accept(decoder.chunk, receipt.acceptedFrames);
        }
        offset += accepted;
        body.written += accepted;
        if (owns(source) && accepted) {
          waits.started(source);
          body.committed?.();
          body.committed = undefined;
          playback.sourceAccepted(source, receipt.acceptedFrames);
          playback.sourceAudio(source, accepted / 176400 * 1000);
        }
        const pendingMetadata = metadataWrites.get(source)!.pending;
        while (
          owns(source) && body.written > 0 && pendingMetadata.length &&
          pendingMetadata[0].sourceFrame <= BigInt(body.written / 4)
        ) {
          const status = await transport(() =>
            sink.metadata(pendingMetadata[0])
          );
          if (status === 'accepted') pendingMetadata.shift();
          else if (status === 'canceled') return false;
          else await wait(10, source);
        }
        if (!owns(source)) return false;
        if (receipt.status === 'error' || receipt.status === 'canceled') {
          transportFailed(
            new Error(
              `RAOP append failed: ${receipt.status}/${
                receipt.error ?? 'none'
              }`,
            ),
          );
          return false;
        }
      } finally {
        settled();
      }
      if (offset < data.length) await wait(10, source);
    }
    return owns(source);
  };
  // Decoder input through decoder EOF. With a requested crossfade, the last
  // frames stay in a rolling tail until the boundary is decided.
  const writeBody = async (
    read: PlaybackRead,
    mapping: TimelineSource,
    input: NonNullable<Acquired>,
    holdFrames: () => bigint,
    fadeReadiness: (body: Body) => boolean | Promise<unknown>,
    committed: () => void,
  ): Promise<Body | null> => {
    const { source } = read, { pcm } = input;
    const body: Body = {
      read,
      mapping,
      written: 0,
      hold: createTailHold(holdFrames()),
      committed,
    };
    let observed = false;
    let releaseOwned = false;
    const feed = async (chunk: Uint8Array, decoded: boolean) => {
      if (!observed && chunk.length) {
        observed = true;
        deps.inputObserved?.('first', read, chunk.length);
      }
      const frames = holdFrames();
      if (!frames && !body.hold.frames) {
        return await append(body, chunk, decoded ? { pcm, chunk } : undefined);
      }
      if (decoded) pcm.accept(chunk, BigInt(chunk.length / 4));
      for (const part of body.hold.push(chunk, frames)) {
        if (!await append(body, part)) return false;
      }
      return owns(source);
    };
    const nextPart = async (
      next: () => Promise<IteratorResult<Uint8Array>>,
    ): Promise<IteratorResult<Uint8Array>> => {
      if (!body.hold.frames) return await next();
      let settled = false;
      const pending = next().finally(() => settled = true);
      void pending.catch(() => {});
      function finishAtEof() {
        // Only this reader owns the outgoing decoder. Join its last read
        // and release in the same scope as sink completions and shutdown,
        // but do not make the admitted mix depend on resource disposal.
        releaseOwned = true;
        void operations.run(async () => {
          try {
            try {
              await pending;
            } finally {
              await releaseInput(pcm);
            }
          } catch (error) {
            deps.sourceCleanupFailed(read.entry, error);
          }
        }).catch(transportFailed);
        return { done: true, value: undefined } as const;
      }
      // Before the first append there is no native input window. Spend at most
      // the held chunk's own playing time on another read, so ready startup PCM
      // cannot wait indefinitely while prompt decoders retain their fade tail.
      const deadline = acceptedInput
        ? await inputWindow()
        : performance.now() + Number(body.hold.frames) * 1000 / 44100;
      const remaining = deadline - performance.now();
      const untilDeadline = remaining > 0
        ? wait(remaining, source)
        : Promise.resolve();
      if (!settled && !pcm.eof && remaining > 0) {
        const signal = pcm.eofReached;
        const eof = Promise.withResolvers<void>();
        const onEof = () => eof.resolve();
        if (signal?.aborted) onEof();
        else signal?.addEventListener('abort', onEof, { once: true });
        try {
          await Promise.race([pending, untilDeadline, eof.promise]);
        } finally {
          signal?.removeEventListener('abort', onEof);
        }
      }
      while (!settled && pcm.eof && owns(source)) {
        const readiness = fadeReadiness(body);
        if (readiness === true) return finishAtEof();
        if (performance.now() >= deadline) break;
        // A head may become ready after EOF. Give it only the time already
        // budgeted for this read, even if the decoder is still being disposed.
        const boundary = [pending, untilDeadline];
        if (readiness === false) {
          await Promise.race(boundary);
          break;
        }
        const readinessChanged = await Promise.race([
          ...boundary.map((event) => event.then(() => false)),
          readiness.then(() => true),
        ]);
        if (!readinessChanged) break;
      }
      if (!settled && owns(source)) {
        // No mix is ready. Spend the retained PCM before a slow read or
        // disposal can starve native output.
        if (!await append(body, body.hold.take())) {
          return { done: true, value: undefined };
        }
      }
      return await pending;
    };
    try {
      if (pcm.originFrame !== mapping.originFrame) {
        throw new Error('Playback source differs from its timeline origin');
      }
      if (input.ready.length && !await feed(input.ready, false)) return null;
      let part = input.prefetch
        ? await nextPart(() => input.prefetch!.next())
        : input.head;
      while (!part.done && owns(source)) {
        if (!await feed(part.value, true)) return null;
        part = await nextPart(() => pcm.next());
      }
      if (!owns(source)) return null;
      if (
        pcm.eof && source.startMs > 0 && !body.written && !body.hold.frames
      ) {
        // Nothing is left at this place: the entry ends here. A source needs a
        // frame to reach its end at the speakers, so one silent frame carries
        // it through the same boundary as any other ending.
        if (!await append(body, new Uint8Array(4))) return null;
      }
      if (!pcm.eof || !(body.written + Number(body.hold.frames) * 4)) {
        throw new Error('Empty or incomplete decoder stream');
      }
      deps.inputObserved?.(
        'end',
        read,
        body.written + Number(body.hold.frames) * 4,
      );
      playback.reportSourceOutcome(source, 'eof');
      return owns(source) ? body : null;
    } finally {
      if (!releaseOwned) await releaseInput(pcm);
    }
  };
  // Append the held tail (optionally its overlap with the incoming head) and
  // seal the source behind it.
  const finalize = async (body: Body, incomingHead?: Uint8Array) => {
    const { read: { source }, mapping } = body;
    const tail = body.hold.take();
    const split = tail.length - (incomingHead?.length ?? 0);
    if (split && !await append(body, tail.subarray(0, split))) return null;
    if (
      incomingHead &&
      !await append(body, mixCrossfade(tail.subarray(split), incomingHead))
    ) return null;
    const target = BigInt(body.written / 4);
    if (!target) throw new Error('Empty or incomplete decoder stream');
    if (!playback.sealSource(source, target)) return null;
    let marker;
    do {
      marker = await transport(() => sink.seal(epoch, mapping.source, target));
      if (marker.status === 'accepted') break;
      if (!['backpressure', 'not-ready'].includes(marker.status)) {
        throw new TransportFailure(`RAOP seal failed: ${marker.status}`);
      }
      await wait(10, source);
    } while (owns(source));
    if (!owns(source)) return null;
    observeCompletion(source, mapping, target, needsCompatibility(body));
    return { inputEnd: marker.inputEnd, frames: target };
  };
  const prefetch = (input: Input, frames: bigint) => {
    if (!input.prefetch && frames > 0n) {
      input.prefetch = createPlaybackHead(
        input.pcm,
        input.head,
        frames,
        (work) => operations.run(work),
      );
    }
    return input.prefetch;
  };
  const endStream = async (source: PlaybackSource, target: bigint) => {
    const result = await transport(() => sink.endStream(epoch, target));
    if (result.status !== 'accepted') {
      throw new TransportFailure(`RAOP end failed: ${result.status}`);
    }
    await transport(() => sink.waitDrain(epoch));
    if (!owns(source)) return;
    drained = true;
    publications.get(source)?.resolve();
  };
  const requestedFrames = () => deps.crossfadeFrames?.() ?? 0n;
  /** The overlap this outgoing entry may offer its successor. */
  const outgoingFrames = (entry: QueueEntry) =>
    crossfades(entry) ? requestedFrames() : 0n;
  const work = operations.run(async () => {
    let read = deps.initial, mapping = bind(read);
    if (!mapping) return;
    let input: Acquired = null;
    type End = NonNullable<Awaited<ReturnType<typeof finalize>>>;
    let end: End | null = null;
    let body: Body | null = null;
    let handoff:
      | { body: Body; end: End }
      | undefined;
    try {
      boundaries: while (live()) {
        if (!owns(read.source)) {
          if (!handoff || !owns(handoff.body.read.source)) return;
          try {
            if (input) await releaseInput(input.pcm);
          } catch (error) {
            deps.sourceCleanupFailed(read.entry, error);
          }
          input = null;
          body = handoff.body;
          read = body.read;
          mapping = body.mapping;
          end = handoff.end;
          handoff = undefined;
        }
        // Preparation and one incoming head run concurrently with the outgoing
        // decoder, while the core keeps public current at the playing cursor.
        let pendingReady = false;
        let successor: Successor | undefined;
        const pending = endsNaturally(read.entry)
          ? future(read.source).then((next) => {
            pendingReady = true;
            return successor = next;
          })
          : null;
        void pending?.catch(() => {});
        if (!body) {
          input ??= await acquire(read);
          if (!input) return;
          const writing = input, { entry } = read;
          input = null;
          try {
            body = await writeBody(
              read,
              mapping,
              writing,
              () => pending ? outgoingFrames(entry) : 0n,
              (outgoing) => {
                const requested = requestedFrames();
                const tail = outgoing.hold.frames;
                const overlap = requested < tail ? requested : tail;
                if (
                  overlap < 2n || !crossfades(outgoing.read.entry) ||
                  needsCompatibility(outgoing)
                ) return false;
                if (!pendingReady && pending) return pending;
                if (
                  successor?.status !== 'read' ||
                  successor.read.source.signal.aborted ||
                  !crossfades(successor.read.entry)
                ) return false;
                const head = successor.input?.prefetch;
                if (!head) return false;
                if (head.finished) return head.frames >= 3n;
                if (head.frames > overlap) return true;
                return head.changed;
              },
              () => {
                if (!handoff) return;
                publications.get(handoff.body.read.source)?.resolve();
                handoff = undefined;
              },
            );
          } catch (error) {
            if (owns(read.source) || !live() || !handoff) throw error;
            deps.sourceCleanupFailed(read.entry, error);
          }
          if (!body && live() && handoff && owns(handoff.body.read.source)) {
            // No replacement frame committed: the previous seal still owns
            // the input endpoint and publication until a valid handoff/end.
            body = handoff.body;
            read = body.read;
            mapping = body.mapping;
            end = handoff.end;
            handoff = undefined;
          }
        }
        if (!body || !live()) return;
        const outgoing = body;
        let requested = outgoingFrames(outgoing.read.entry);
        let skippedReason: CrossfadeRecord['reason'] = 'compatibility';
        let inputDeadline: number | undefined;
        const withinInputWindow = async (
          ready: Promise<unknown>,
          source = read.source,
        ) => {
          inputDeadline ??= await inputWindow();
          const remaining = inputDeadline - performance.now();
          if (remaining > 0) {
            await Promise.race([ready, wait(remaining, source)]);
          }
        };
        const plain = async () => (end ??= await finalize(outgoing));
        if (needsCompatibility(outgoing)) {
          if (!await plain()) return;
          await transport(() =>
            sink.compatibilitySilence(epoch, mapping!.source)
          );
          while (
            owns(read.source) &&
            playback.sourcePlanView().playing !== read.source
          ) {
            await wait(10, read.source);
          }
          while (
            owns(read.source) &&
            playback.sourceCompatibilityRemaining(read.source) > 0
          ) {
            await wait(
              playback.sourceCompatibilityRemaining(read.source),
              read.source,
            );
          }
        }
        const endInput = async () => {
          const sealed = await plain();
          if (sealed) await endStream(read.source, sealed.inputEnd);
        };
        if (pending && !pendingReady && !end) {
          if (requested > 0n && body.hold.frames >= 2n) {
            await withinInputWindow(pending);
          }
          // The next decoder cannot withhold healthy outgoing audio. Its head
          // may arrive later, but this boundary is now committed as solo PCM.
          if (!pendingReady) {
            skippedReason = body.hold.frames < 2n
              ? 'short-outgoing'
              : 'incoming-not-ready';
            if (!await plain()) return;
          }
        }
        let next: Successor = pending ? await pending : { status: 'end' };
        for (;;) {
          if (!live()) return;
          if (!owns(read.source)) {
            // An edit withdrew this source before it was committed. Its
            // successor went with it; an owned handoff resumes from its seal.
            if (next.status === 'read') await discard(next);
            continue boundaries;
          }
          if (next.status === 'closed') {
            next = await future(read.source);
            continue;
          }
          if (next.status === 'failed') {
            // The failure is retained, but its queue relationship can have
            // changed while the outgoing reader was finishing cleanup.
            if (!playback.finishSources(read.source)) {
              next = await future(read.source);
              continue;
            }
            await endInput();
            return;
          }
          if (next.status === 'end') {
            // EOF may follow an earlier exhausted prefetch and a later ordinary
            // append. Recheck that relationship before committing input end.
            if (
              endsNaturally(read.entry) &&
              (continuous
                ? !playback.finishSources(read.source)
                : mayPrepareAfter(read.source))
            ) {
              next = await future(read.source);
              continue;
            }
            await endInput();
            return;
          }
          if (next.status === 'unavailable') {
            if (mayPrepareAfter(read.source)) {
              next = await future(read.source);
              continue;
            }
            playback.stopAfterSource(read.source, next.reason);
            await endInput();
            return;
          }
          if (next.read.source.signal.aborted) {
            await discard(next);
            next = await future(read.source);
            continue;
          }
          if (!next.input) {
            // Its failure is due-only core policy. End the healthy prefix so its
            // exact tail can complete before that failure is published.
            await endInput();
            return;
          }
          requested = outgoingFrames(outgoing.read.entry);
          if (crossfades(next.read.entry)) prefetch(next.input, requested);
          const headInput = next.input.prefetch;
          const wanted = () => {
            const frames = outgoingFrames(outgoing.read.entry);
            return (frames < outgoing.hold.frames
              ? frames
              : outgoing.hold.frames) + 1n;
          };
          while (
            !end && headInput && !headInput.finished &&
            headInput.frames < wanted() && owns(read.source) &&
            owns(next.read.source)
          ) {
            if (deps.crossfadeWaiting) {
              await deps.crossfadeWaiting(
                read.source.entryId,
                next.read.source.entryId,
              );
            }
            await withinInputWindow(headInput.changed, next.read.source);
            if (performance.now() >= (inputDeadline ?? 0)) break;
          }
          // Head preparation yields to queue edits. Re-enter the same lease
          // selection boundary before freezing PCM or committing its handoff.
          if (next.read.source.signal.aborted) continue;
          if (!owns(read.source)) return;
          break;
        }
        // No overlap has been bound or submitted while the head was pending.
        // Capture its setting only now; accepted overlap PCM stays immutable.
        requested = outgoingFrames(outgoing.read.entry);
        const ready = next.input.prefetch?.freeze();
        if (ready) next.input.ready = ready.bytes;
        if (ready?.failed) {
          if (owns(next.read.source)) {
            waits.failed(next.read.source);
            playback.reportSourceOutcome(next.read.source, 'decode-error');
          }
          try {
            await releaseInput(next.input.pcm);
          } catch (error) {
            deps.sourceCleanupFailed(next.read.entry, error);
          }
          await endInput();
          return;
        }
        let incoming: Uint8Array | undefined;
        if (end && requested > 0n) {
          deps.crossfadeObserved?.({
            outgoingEntryId: read.source.entryId,
            incomingEntryId: next.read.source.entryId,
            requestedFrames: requested,
            appliedFrames: 0n,
            reason: skippedReason,
          });
        } else if (requested > 0n) {
          let plan: ReturnType<typeof crossfadePlan> = {
            appliedFrames: 0n,
            reason: 'ineligible',
          };
          if (crossfades(next.read.entry) && ready) {
            plan = crossfadePlan({
              requestedFrames: requested,
              outgoingFrames: body.hold.frames,
              incomingFrames: ready.frames,
              // A pending read may be EOF: never consume the incoming source's
              // entire available head and leave it without its own marker.
              incomingEnded: true,
            });
            if (!ready.ended && plan.reason === 'short-incoming') {
              plan = { ...plan, reason: 'incoming-not-ready' };
            }
          }
          // Bind before the mix enters native input: a later edit of the
          // incoming item is then an accepted-future discontinuity.
          if (
            plan.appliedFrames &&
            playback.overlapSource(next.read.source, plan.appliedFrames)
          ) {
            const bytes = Number(plan.appliedFrames) * 4;
            incoming = next.input.ready.subarray(0, bytes);
            next.input.ready = next.input.ready.subarray(bytes);
            overlap(next.read.source, next.mapping, plan.appliedFrames);
          } else if (plan.appliedFrames) {
            plan = { appliedFrames: 0n, reason: 'ineligible' };
          }
          deps.crossfadeObserved?.({
            outgoingEntryId: read.source.entryId,
            incomingEntryId: next.read.source.entryId,
            requestedFrames: requested,
            appliedFrames: plan.appliedFrames,
            reason: plan.reason,
          });
        }
        if (!end && !(end = await finalize(body, incoming))) {
          await next.input.pcm.return();
          return;
        }
        // An overlapped head already committed B while finalizing A. With no
        // overlap, retain A's seal until B's own first accepted append.
        if (incoming?.length) {
          waits.started(next.read.source);
          publications.get(read.source)?.resolve();
          handoff = undefined;
        } else handoff = { body: outgoing, end };
        read = next.read;
        mapping = next.mapping;
        input = next.input;
        end = null;
        body = null;
      }
    } catch (error) {
      if (owns(read.source)) {
        if (error instanceof TransportFailure) transportFailed(error);
        else {
          waits.failed(read.source);
          deps.contentFailed(read.entry, error);
          playback.reportSourceOutcome(read.source, 'decode-error');
        }
      }
    } finally {
      waits.close();
      if (input) await releaseInput(input.pcm);
    }
  });
  void work.catch(transportFailed);
  return {
    get drained() {
      return drained;
    },
    settled: work.finally(() => operations.close()),
    mapping(source: PlaybackSource) {
      return mappings.get(source);
    },
    admitted(mapping: TimelineSource) {
      return acceptedMappings.has(mapping);
    },
    cancel() {
      waits.close();
      controller.abort();
      for (const source of leases) playback.cancelSource(source);
    },
    async close() {
      this.cancel();
      await operations.close();
    },
  };
}
