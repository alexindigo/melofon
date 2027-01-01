// Cold plain-HTTP control -> real file decoder -> production boot -> native RAOP.
import { assert, assertEquals } from '@std/assert';
import { fixturePcm, stageDecodedPcm } from './decoded-pcm.ts';
import { apiFixture } from './api.ts';
import { HANG_GUARD_MS, withinRunningTime } from './http.ts';
import { createMedia } from '../../src/media.ts';
import { createLibrary } from '../../src/library.ts';
import { createLibraries } from '../../src/libraries.ts';
import { scanLibrary } from '../../src/scan.ts';
import { createOutputs } from '../../src/player.ts';
import { createQueueResolver, isWebReference } from '../../src/queue-source.ts';
import type { Playback } from '../../src/playback.ts';
import { createPlayers, type Players } from '../../src/players.ts';
import { createPlaybackReports } from '../../src/playback-reports.ts';
import { createNowPlaying } from '../../src/nowplaying.ts';
import { createAirplayBoot } from '../../src/boots/airplay.ts';
import { createFfiStream } from '../../src/boots/raop-ffi.ts';
import { createTestAirplayDevices } from './airplay-devices.ts';
import { startFakeRaop } from './fake-raop.ts';
import { preferredWireInt as wireInt } from '../../layers/owntone/payloads.ts';
import { traceTimelineAudio } from './raop-timeline-audio.ts';
import type { PlaybackSource } from '../../src/player.ts';
import type { QueueMedia, QueueReference } from '../../src/queue-source.ts';
import type {
  AirplayCompletionKey,
  AirplayCompletionResult,
  AirplayTimelineStream,
} from '../../src/boots/airplay-profile.ts';
import {
  createPlaybackSource,
  type PlaybackPcm,
} from '../../src/playback-source.ts';
import { createRadioSource } from '../../src/radio-source.ts';
import { createNetwork } from '../../src/lookups/net.ts';
import { httpRadio } from './http-radio.ts';
import type { RadioReply } from './http-radio.ts';
import type { SourceMetadata } from '../../src/queue-source.ts';
import { createPersistence } from '../../src/persistence.ts';
import type { Log } from '../../src/logging.ts';
import type { WaitClock } from '../../src/song-wait.ts';
import type {
  AirplaySourceCancelResult,
  AirplaySourceCutoff,
} from '../../src/boots/airplay-profile.ts';

// Hold an occurrence, not a queue entry: repeats can reuse the same entry ID.
// Admit a head so the reader can hand off, but withhold the tail and EOF.
export function holdOccurrenceAppend(source: bigint, frames: bigint) {
  let epoch: bigint | undefined;
  let accepted = 0n;
  let released = false;
  return {
    release() {
      released = true;
    },
    async append(
      request: Parameters<AirplayTimelineStream['appendSource']>[0],
      append: AirplayTimelineStream['appendSource'],
    ) {
      epoch ??= request.epoch;
      if (released || request.epoch !== epoch || request.source !== source) {
        return await append(request);
      }
      const receipt = await append({
        ...request,
        pcm: request.pcm.subarray(0, Number(frames - accepted) * 4),
      });
      accepted += receipt.acceptedFrames;
      return receipt;
    },
    async presented(native: AirplayTimelineStream) {
      return epoch !== undefined && accepted === frames &&
        (await native.progress(epoch, source))?.sourceFrames === frames;
    },
  };
}

type ReadHead = (next: PlaybackPcm['next']) => ReturnType<PlaybackPcm['next']>;

export function interceptSourceHead(pcm: PlaybackPcm, readHead: ReadHead) {
  let first = true;
  return {
    ...pcm,
    get eof() {
      return pcm.eof;
    },
    get acceptedFrames() {
      return pcm.acceptedFrames;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      if (!first) return pcm.next();
      first = false;
      return readHead(() => pcm.next());
    },
  };
}

export async function nativeHttpFixture(options: {
  pcm: Uint8Array;
  additionalPcm?: Uint8Array[];
  additionalSourcePaths?: string[];
  titles?: string[];
  durations?: (number | null)[];
  metadata?: boolean;
  radioReply?: (wav: Uint8Array) => RadioReply;
  metadataObserved?: (metadata: SourceMetadata, sourceFrame: bigint) => void;
  declaredMs?: number | null;
  acquisition?: Promise<void>;
  web?: 'finite' | 'live';
  beforeInputEof?: Promise<void>;
  afterFirstChunk?: Promise<void>;
  receiver?: Parameters<typeof startFakeRaop>[0];
  receiverCount?: number;
  receiverSelection?: boolean[];
  /** Hold one speaker's connection before it can be scheduled. */
  beforeRecordReply?: (receiver: number) => Promise<void>;
  /** Reconnect lost speakers after these delays; omit for never. */
  retryBackoffMs?: number[];
  beforeDecode?: (path: string, startMs: number) => Promise<void>;
  /** Hold an opened file before it gives its first audio. */
  beforeDecodedHead?: (path: string) => Promise<void>;
  log?: Log;
  waitClock?: WaitClock;
  /** Stage tiny file fixtures through real decode before giving PCM to the reader. */
  bufferDecodedPcm?: boolean | ((path: string) => boolean);
  afterDecodedChunk?: (
    path: string,
    frames: bigint,
    signal?: AbortSignal,
  ) => Promise<void>;
  decoderReturn?: (path: string, startMs: number) => Promise<void>;
  decoderHead?: (path: string, frames: bigint) => void;
  readSourceHead?: (
    entry: QueueMedia,
    next: PlaybackPcm['next'],
  ) => ReturnType<PlaybackPcm['next']>;
  persist?: boolean;
  directory?: string;
  storeDir?: string;
  restore?: boolean;
  targetChecks?: boolean;
  /** Hold a start before it commits. Needs `targetChecks`. */
  preparePlayback?: () => Promise<void>;
  completionPublication?: (source: bigint) => Promise<void>;
  /** Hold reader progress independently of direct reads from `native`. */
  beforeProgress?: (source: bigint) => Promise<void>;
  cutoffCapture?: Promise<void>;
  beforeCutoff?: (epoch: bigint, source: bigint) => Promise<void>;
  copyObserved?: (playerId: number) => void;
  seekAdmitted?: (positionMs: number) => void;
  sourcePath?: string;
  sourceOpened?: (source: PlaybackSource) => void;
  resolveSource?: (
    reference: QueueReference,
    resolve: () => Promise<QueueMedia | null>,
  ) => Promise<QueueMedia | null>;
  crossfadeMs?: () => number;
  crossfadeObserved?: Parameters<
    typeof createAirplayBoot
  >[0]['crossfadeObserved'];
  crossfadeWaiting?: Parameters<
    typeof createAirplayBoot
  >[0]['crossfadeWaiting'];
  append?: (
    request: Parameters<AirplayTimelineStream['appendSource']>[0],
    append: AirplayTimelineStream['appendSource'],
  ) => ReturnType<AirplayTimelineStream['appendSource']>;
}) {
  const directory = options.directory ??
    await Deno.makeTempDir({ prefix: 'native-http-' });
  await Deno.mkdir(`${directory}/media`, { recursive: true });
  const wav = new Uint8Array(44 + options.pcm.length);
  const view = new DataView(wav.buffer), text = new TextEncoder();
  wav.set(text.encode('RIFF'), 0);
  view.setUint32(4, wav.length - 8, true);
  wav.set(text.encode('WAVEfmt '), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, 44100, true);
  view.setUint32(28, 176400, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  wav.set(text.encode('data'), 36);
  view.setUint32(40, options.pcm.length, true);
  wav.set(options.pcm, 44);
  if (options.sourcePath) {
    await Deno.copyFile(
      options.sourcePath,
      `${directory}/media/source.${options.sourcePath.split('.').pop()}`,
    );
  } else await Deno.writeFile(`${directory}/media/source.wav`, wav);
  for (const [i, pcm] of (options.additionalPcm ?? []).entries()) {
    const file = new Uint8Array(44 + pcm.length);
    file.set(wav.subarray(0, 44));
    const header = new DataView(file.buffer);
    header.setUint32(4, file.length - 8, true);
    header.setUint32(40, pcm.length, true);
    file.set(pcm, 44);
    await Deno.writeFile(`${directory}/media/next-${i}.wav`, file);
  }
  const additionalFiles = [
    ...(options.additionalPcm ?? []).map((_, i) => `next-${i}.wav`),
    ...(options.additionalSourcePaths ?? []).map((path, i) =>
      `next-${i + (options.additionalPcm?.length ?? 0)}.${
        path.split('.').pop()
      }`
    ),
  ];
  for (const [i, path] of (options.additionalSourcePaths ?? []).entries()) {
    await Deno.copyFile(
      path,
      `${directory}/media/${
        additionalFiles[i + (options.additionalPcm?.length ?? 0)]
      }`,
    );
  }
  const receivers = await Promise.all(
    Array.from(
      { length: options.receiverCount ?? 1 },
      (_, index) =>
        startFakeRaop({
          captureAudio: true,
          captureWire: true,
          ...(options.beforeRecordReply && {
            beforeRecordReply: () => options.beforeRecordReply!(index),
          }),
          ...options.receiver,
        }),
    ),
  );
  const receiver = receivers[0];
  let playback!: Playback;
  let players!: Players;
  let reports!: ReturnType<typeof createPlaybackReports>;
  let devices!: ReturnType<typeof createTestAirplayDevices>;
  let outputOwner!: ReturnType<typeof createOutputs>;
  let timer: ReturnType<typeof setInterval> | undefined;
  let opens = 0, songId = '';
  let songIds: string[] = [];
  const published = new Set<PlaybackSource>();
  const playingSubscriptions: (() => void)[] = [];
  const origins: number[] = [], cutoffs: AirplaySourceCancelResult[] = [];
  const inputOrigins: bigint[] = [], sourceOrigins: bigint[] = [];
  const capturedCutoffs: AirplaySourceCutoff[] = [], cancelAcks: bigint[] = [];
  const cancelTimes: { before: number; after: number }[] = [];
  let persistence!: ReturnType<typeof createPersistence>;
  let native!: AirplayTimelineStream, token: PlaybackSource | undefined;
  let key: AirplayCompletionKey | undefined;
  const ackStates: { state: string; generation: number }[] = [];
  const completions: AirplayCompletionResult[] = [];
  const audio = traceTimelineAudio(() => {
    const stream = createFfiStream();
    native = stream;
    return {
      ...stream,
      appendSource: (request) =>
        options.append
          ? options.append(request, stream.appendSource)
          : stream.appendSource(request),
      async waitCompletion(key) {
        const result = await stream.waitCompletion(key);
        completions.push(result);
        return result;
      },
      ...(options.beforeProgress && {
        async progress(epoch, source) {
          if (source !== undefined) await options.beforeProgress!(source);
          return await stream.progress(epoch, source);
        },
      }),
      get epoch() {
        return stream.epoch;
      },
      async seal(epoch, source, target) {
        const result = await stream.seal(epoch, source, target);
        if (result.status === 'accepted') {
          key = { epoch, source, target, revision: 1n };
        }
        return result;
      },
      async ackCompletion(key) {
        ackStates.push(playback.playerView());
        await stream.ackCompletion(key);
      },
      async cancelSource(...args) {
        const [epoch, source, retire, capture] = args;
        if (options.beforeCutoff) await options.beforeCutoff(epoch, source);
        const before = receiver.nowMs();
        let captured: Promise<void> | undefined;
        const pending = stream.cancelSource(epoch, source, retire, (cutoff) => {
          capturedCutoffs.push(cutoff);
          if (options.cutoffCapture) {
            captured = options.cutoffCapture.then(() => capture?.(cutoff));
            void captured.catch(() => {});
          } else capture?.(cutoff);
        });
        cancelTimes.push({ before, after: receiver.nowMs() });
        const result = await pending;
        await captured;
        cutoffs.push(result);
        return result;
      },
      async ackCancel(epoch) {
        await stream.ackCancel(epoch);
        cancelAcks.push(epoch);
      },
    };
  });
  const radio = options.web
    ? httpRadio(() =>
      options.radioReply?.(wav) ?? ({
        headers: {
          'content-type': 'audio/wav',
          ...(options.web === 'live'
            ? { 'icy-name': 'Finite live response' }
            : {}),
        },
        body: [wav],
      })
    )
    : undefined;
  const f = await apiFixture({
    storeDir: options.storeDir,
    hats: {
      layersRoot: 'layers',
      extraPorts: 1,
      env: ([port]) => ({ MELOFON_LISTEN_owntone: `${port},${port}` }),
    },
    services: async (f) => {
      const { notify } = f;
      assert(notify);
      const libraries = createLibraries(f.store);
      if (!(await libraries.list()).length) {
        await libraries.add('Native gate', `${directory}/media`);
      }
      await scanLibrary(f.store);
      const catalog = createLibrary(f.store);
      const songs = await catalog.listSongs({ offset: 0, size: 100 });
      songId = songs.find((s) => /\/source\./.test(s.path))!.id;
      songIds = [
        songId,
        ...additionalFiles.map((file) =>
          songs.find((s) => s.path.endsWith(`/${file}`))!.id
        ),
      ];
      const library = {
        ...catalog,
        async getSong(id: string) {
          const song = await catalog.getSong(id);
          return song
            ? {
              ...song,
              ...(options.declaredMs !== undefined
                ? { durationMs: options.declaredMs }
                : {}),
              ...(options.durations?.[songIds.indexOf(id)] !== undefined
                ? { durationMs: options.durations[songIds.indexOf(id)] }
                : {}),
              ...(options.titles?.[songIds.indexOf(id)]
                ? { title: options.titles[songIds.indexOf(id)] }
                : {}),
            }
            : null;
        },
      };
      persistence = createPersistence(f.store);
      const outputs = outputOwner = createOutputs({
        notify,
        persistence: options.persist ? persistence : undefined,
      });
      for (const [index, peer] of receivers.entries()) {
        outputs.register({
          id: String(index + 1),
          name: 'Scheduled gate',
          type: 'AirPlay',
          host: '127.0.0.1',
          port: peer.port,
          selected: options.receiverSelection?.[index] ?? true,
          volume: 100,
          connectionStrategy: 'owntone',
        });
        if (options.persist) await outputs.adopt(String(index + 1));
      }
      const media = createMedia();
      const wrappedMedia: typeof media = {
        ...media,
        async decodeInputPcm(input, settings) {
          const decoded = await media.decodeInputPcm(input, settings);
          inputOrigins.push(decoded.originFrame);
          // Preparation has no start frame. Hold only the playback decoder's
          // EOF, leaving probe and complete-body duration measurements intact.
          const beforeEof = options.beforeInputEof;
          if (!beforeEof || settings?.startFrame === undefined) return decoded;
          return {
            ...decoded,
            get eof() {
              return decoded.eof;
            },
            async next() {
              const result = await decoded.next();
              if (result.done) await beforeEof;
              return result;
            },
          };
        },
        async decodePcm(path, settings) {
          opens++;
          origins.push(settings?.startMs ?? 0);
          await options.acquisition;
          await options.beforeDecode?.(path, settings?.startMs ?? 0);
          let decoded = await media.decodePcm(path, settings);
          const buffer = options.bufferDecodedPcm;
          if (
            decoded && (typeof buffer === 'function' ? buffer(path) : buffer)
          ) {
            decoded = await stageDecodedPcm(decoded);
          }
          if (decoded && (options.decoderReturn || options.decoderHead)) {
            const original = decoded;
            let returned: Promise<IteratorResult<Uint8Array>> | undefined;
            decoded = {
              ...original,
              get eof() {
                return original.eof;
              },
              async next() {
                const result = await original.next();
                if (!result.done) {
                  options.decoderHead?.(path, BigInt(result.value.length / 4));
                }
                return result;
              },
              return() {
                return returned ??= original.return().finally(() =>
                  options.decoderReturn?.(path, settings?.startMs ?? 0)
                );
              },
            };
          }
          if (
            !decoded || !options.afterFirstChunk &&
              !options.afterDecodedChunk && !options.beforeDecodedHead
          ) {
            return decoded;
          }
          return fixturePcm(
            (async function* () {
              let first = true;
              await options.beforeDecodedHead?.(path);
              for await (const chunk of decoded) {
                yield chunk;
                await options.afterDecodedChunk?.(
                  path,
                  BigInt(chunk.length / 4),
                  settings?.signal,
                );
                if (first) {
                  first = false;
                  await options.afterFirstChunk;
                }
              }
            })(),
            decoded,
          );
        },
      };
      const sourceOwner = createPlaybackSource({
        media: wrappedMedia,
        state: f.state,
        radio: createRadioSource({
          network: createNetwork({ state: f.state }),
          state: f.state,
        }),
      });
      const sources = {
        ...sourceOwner,
        async open(
          media: Parameters<typeof sourceOwner.open>[0],
          settings: Parameters<typeof sourceOwner.open>[1],
        ) {
          const pcm = await sourceOwner.open(media, {
            ...settings,
            onMetadata(metadata, frame) {
              options.metadataObserved?.(metadata, frame);
              settings.onMetadata?.(metadata, frame);
            },
          });
          if (pcm) sourceOrigins.push(pcm.originFrame);
          const readHead = options.readSourceHead;
          if (!pcm || !readHead) return pcm;
          return interceptSourceHead(pcm, (next) => readHead(media, next));
        },
      };
      const nowPlaying = createNowPlaying(f.store);
      reports = createPlaybackReports({
        nowPlaying,
        library,
        notify,
        serverRows: () => players?.serverRows() ?? [],
      });
      const resolveCatalog = createQueueResolver({
        getSong: library.getSong,
        getStation: () => Promise.resolve(null),
      });
      function resolveReference(reference: QueueReference) {
        if (!options.resolveSource) return resolveCatalog(reference);
        return options.resolveSource(reference, async function inspectSource() {
          if (!isWebReference(reference)) return resolveCatalog(reference);
          assert(radio);
          // Inspect the actual URL before restoring the caller's reference.
          const media = await resolveCatalog({
            kind: 'url',
            url: `${radio.origin}/source`,
          });
          assert(media);
          const prepared = await sources.prepare(
            media,
            new AbortController().signal,
          );
          assert(prepared.facts.kind === 'web');
          return { reference, facts: prepared.facts };
        });
      }
      if (options.web) await f.state.set('playback.source.retryBackoffMs', '');
      devices = createTestAirplayDevices(
        outputs,
        undefined,
        () => {
          const traced = audio.stream();
          if (!options.completionPublication) return traced;
          return {
            ...traced,
            get epoch() {
              return traced.epoch;
            },
            async waitCompletion(
              key: Parameters<AirplayTimelineStream['waitCompletion']>[0],
            ) {
              const result = await traced.waitCompletion(key);
              // Trace the terminal receipt, then hold its publication to the
              // reader. A periodic progress poll cannot consume this barrier.
              if (result.status === 'complete') {
                await options.completionPublication!(key.source);
              }
              return result;
            },
          };
        },
        options.metadata ? { md: '0,2' } : {},
      );
      players = await createPlayers({
        store: f.store,
        persistence,
        outputs,
        reports,
        notify,
        maxResumeAgeMs: options.restore ? 60_000 : 0,
        playback: {
          library,
          nowPlaying,
          cfg: f.cfg,
          resolveQueueReference: resolveReference,
          ...(options.web
            ? { prepareQueueMedia: sources.prepare, state: f.state }
            : {}),
        },
        targets: options.targetChecks
          ? () => ({
            preparePlayback: () =>
              options.preparePlayback?.() ?? Promise.resolve(),
            hasPlaybackTarget: () => outputs.list().some((o) => o.selected),
          })
          : undefined,
        createBoot(playerId, engine, targets) {
          const copyView = engine.queueCopyView;
          engine.queueCopyView = function observeCopyView() {
            const snapshot = copyView();
            options.copyObserved?.(playerId);
            return snapshot;
          };
          const openSource = engine.openSource;
          // Observe the fixed engine used by the boot and by player routes.
          engine.openSource = function observeOpenSource(...args) {
            token = openSource(...args) ?? undefined;
            if (token && !published.has(token)) {
              published.add(token);
              options.sourceOpened?.(token);
            }
            return token ?? null;
          };
          const seek = engine.seek;
          engine.seek = function observeSeek(...args) {
            const result = seek(...args);
            if (args[0].positionMs !== undefined) {
              options.seekAdmitted?.(args[0].positionMs);
            }
            return result;
          };
          playingSubscriptions.push(notify.subscribe(function observePlaying() {
            const playing = engine.sourcePlanView().playing;
            if (!playing || published.has(playing)) return;
            token = playing;
            published.add(playing);
            options.sourceOpened?.(playing);
          }));
          return createAirplayBoot({
            playerId,
            outputs: targets,
            playback: engine,
            notify,
            devices,
            retryBackoffMs: options.retryBackoffMs ?? [],
            crossfadeMs: options.crossfadeMs,
            crossfadeObserved: options.crossfadeObserved,
            crossfadeWaiting: options.crossfadeWaiting,
            log: options.log,
            waitClock: options.waitClock,
            ...(options.web ? { sources } : {}),
            media: wrappedMedia,
          });
        },
      });
      playback = players.get(players.defaultId());
      timer = setInterval(() => void playback.advanceEnded(), 10);
      return {
        outputs,
        playback: players.playback,
        library,
        players,
      };
    },
  });
  const own = async (path: string, method = 'GET', payload?: unknown) => {
    const { response, body } = await withinRunningTime(
      HANG_GUARD_MS,
      async (signal) => {
        const response = await fetch(
          `http://melofon.home:${f.extraPorts[0]}/api${path}`,
          {
            method,
            ...(payload === undefined ? {} : {
              body: JSON.stringify(payload),
              headers: { 'Content-Type': 'application/json' },
            }),
            signal,
          },
        );
        return { response, body: await response.text() };
      },
    );
    assertEquals(response.status, method === 'PUT' ? 204 : 200, body);
    return body ? JSON.parse(body) : undefined;
  };
  return {
    receiver,
    receivers,
    playback,
    players,
    own,
    audio,
    ackStates,
    completions,
    origins,
    inputOrigins,
    sourceOrigins,
    cutoffs,
    capturedCutoffs,
    cancelAcks,
    cancelTimes,
    fixture: f,
    outputs: outputOwner,
    songIds,
    publish(change: () => void) {
      return persistence.publishedCommands.publish(change);
    },
    async saved(playerId = players.defaultId()) {
      await persistence.drain();
      return f.store.playback.loadPlayerState(playerId);
    },
    get native() {
      return native;
    },
    get token() {
      return token;
    },
    get key() {
      return key;
    },
    get opens() {
      return opens;
    },
    play: (start = true) =>
      own(
        `/queue/items/add?uris=${
          encodeURIComponent(
            radio
              ? `${radio.origin}/source`
              : `library:track:${wireInt(songId)}`,
          )
        }${start ? '&playback=start' : ''}`,
        'POST',
      ),
    async close() {
      clearInterval(timer);
      for (const unsubscribe of playingSubscriptions) unsubscribe();
      await players.close();
      devices.close();
      await reports.close();
      await persistence.close();
      for (const peer of receivers) peer.close();
      await f.close();
      await radio?.close();
      if (!options.directory) await Deno.remove(directory, { recursive: true });
    },
  };
}
