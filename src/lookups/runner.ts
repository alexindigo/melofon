import type { Store } from '../store/index.ts';
import { createReleaseSet, releaseOrThrow } from '../releases.ts';
import { dirname, resolve } from 'node:path';
import {
  FILES_MOVING,
  type LookupInput,
  type LookupJob,
  type LookupOutcome,
  PUBLISHER,
} from '../store/lookups.ts';
import type { CandidateInput } from '../store/candidates.ts';
import type { State } from '../state.ts';
import type { SettingValue } from '../settings-schema.ts';
import { createLibrary, type Library } from '../library.ts';
import {
  declareImageDownload,
  imageExtension,
  libraryImagesWritable,
  writeCandidateImage,
} from '../images.ts';
import type { Notify } from '../notify.ts';
import { type Log, scopedLog } from '../logging.ts';
import {
  createUnify,
  PublicationRefusedError,
  type UnifyHandler,
} from '../unify.ts';
import type { LibrarySave } from '../relocate.ts';
import type { ScanService } from '../scan.ts';
import {
  type Capability,
  discoverLookups,
  HOST_PATTERN,
  isReference,
} from './manifest.ts';
import { referenceFacts } from './reference-facts.ts';
import { albumFacts, factsHash } from './album-facts.ts';
import {
  createLookupIntake,
  type LookupTarget,
  type SourceSettings,
} from './intake.ts';
import { createReference, type ReferenceProvider } from '../reference.ts';
import type { ReferenceName, ReferenceType } from '../reference-types.ts';
import { imageHeader } from '../image-header.ts';
import { LookupHost, LookupRevoked } from './host.ts';
import { createJobQueue, type QueueClock, systemClock } from './queue.ts';
import { createLyrics, lyricsCollectionHash } from '../lyrics.ts';
import { createTurn } from '../turn.ts';
import {
  createLookupNetwork,
  intersectHosts,
  type LookupNetwork,
} from './net.ts';

/** Until a job is tried again whose own work had not begun. */
const RETRY_MS = 60_000;
/** The end of a move wakes the saves which wait for it. This is only for a move
 * that ends without anybody trying. */
const MOVING_RETRY_MS = 10 * 60_000;

export async function createLookupRunner(options: {
  store: Store;
  state: State;
  dataDir: string;
  builtin?: string;
  notify?: Notify;
  library?: Library;
  network?: LookupNetwork;
  log?: Log;
  unify?: UnifyHandler;
  scan?: Pick<ScanService, 'request'>;
  /** Saves into files of a library, one at a time and in turn with moves. */
  save?: (save: LibrarySave) => Promise<void>;
  now?: () => number;
  /** Decides when a waiting job may run. */
  clock?: QueueClock;
}) {
  const { store, state } = options;
  const clock = options.clock ?? systemClock;
  const ownTurn = createTurn();
  const save = options.save ??
    ((save: LibrarySave) => ownTurn.run(() => save.work()));
  declareImageDownload(state);
  const lyrics = createLyrics(store, state);
  const log = options.log ?? scopedLog('lookups');
  const library = options.library ??
    createLibrary(store, undefined, {
      dataDir: options.dataDir,
      forWriting: true,
    });
  const network = options.network ?? createLookupNetwork({ log, state });
  const unify = options.unify ??
    createUnify(store, { dataDir: options.dataDir, scan: options.scan });
  const declarations = {
    jobTimeoutSeconds: {
      type: 'integer',
      default: 60,
      minimum: 5,
      maximum: 600,
    },
    maxAttempts: { type: 'integer', default: 3, minimum: 1, maximum: 10 },
    retryDelaysSeconds: {
      type: 'array',
      items: { type: 'integer', minimum: 1 },
      default: [60, 600],
    },
    doneRetentionDays: {
      type: 'integer',
      default: 30,
      minimum: 1,
      maximum: 3650,
    },
  };
  for (const [key, schema] of Object.entries(declarations)) {
    state.declare(`lookups.${key}`, schema);
  }
  const plugins = await discoverLookups(
    options.builtin ?? 'lookups',
    options.dataDir,
  );
  const releases = createReleaseSet();
  const hosts = plugins.map((p) => {
    const host: LookupHost = new LookupHost(p, network, {
      log,
      onStateChange() {
        options.notify?.emit(['plugins'], { plugins: [p.id] }, 'admins');
        if (host.state === 'ready' && intake.missedWork(host)) look();
      },
    });
    releases.add(`host:${p.id}`, () => host.stop(), 20);
    return host;
  });
  for (const plugin of plugins) {
    const prefix = `lookups.plugin.${plugin.id}`;
    state.declare(
      `${prefix}.enabled`,
      { type: 'boolean', default: true },
      `plugin:${plugin.id}`,
    );
    state.declare(`${prefix}.hosts`, {
      type: 'array',
      items: {
        type: 'string',
        pattern: HOST_PATTERN,
      },
      default: [],
    }, `plugin:${plugin.id}`);
    for (
      const [key, schema] of Object.entries(plugin.manifest?.settings ?? {})
    ) state.declare(`${prefix}.settings.${key}`, schema, `plugin:${plugin.id}`);
  }
  let closed = false;
  const shutdown = new AbortController();
  // Filled once startup has settled: nothing may be claimed before then.
  const queues = new Map<string, ReturnType<typeof createJobQueue>>();
  let configuration = Promise.resolve();
  releases.add('configuration', () => configuration, 10);
  const revisions = new Map<LookupHost, number>();
  const applied = new Map<LookupHost, SourceSettings>();
  const intake = createLookupIntake({
    store,
    state,
    library,
    lyrics,
    hosts,
    settings: applied,
    ready: () => configuration,
    closed: () => closed,
    clock,
    log,
  });
  let requests = Promise.resolve();
  let started = false;
  const reportFailure = (error: unknown) => {
    if (!closed) log.event('lookup_failed', { plugin: 'runner', error });
  };
  /** A plugin whose work a stop or its settings took back has not failed. */
  const pluginFailed = (plugin: string, error: unknown) => {
    if (closed || error instanceof LookupRevoked) return;
    log.event('lookup_failed', { plugin, error });
  };
  const look = () => {
    if (started) void intake.look().catch(reportFailure);
  };
  const numeric = async (key: keyof typeof declarations) =>
    Number(await state.getTyped(`lookups.${key}`));
  const limits = async () => ({
    timeoutMs: await numeric('jobTimeoutSeconds') * 1000,
    maxBytes: Number(await state.getTyped('lookups.imageMaxMegabytes')) * 1024 *
      1024,
  });
  const configure = async (host: LookupHost, revision: number) => {
    const manifest = host.plugin.manifest;
    if (!manifest || closed || revisions.get(host) !== revision) return;
    const prefix = `lookups.plugin.${manifest.id}`;
    const enabled = await state.getTyped(`${prefix}.enabled`) as boolean;
    const approved = await state.getTyped(`${prefix}.hosts`) as string[];
    const settings: Record<string, SettingValue | undefined> = {};
    for (const key of Object.keys(manifest.settings)) {
      settings[key] = await state.getTyped(`${prefix}.settings.${key}`);
    }
    if (closed || revisions.get(host) !== revision) return;
    const granted = intersectHosts(manifest.network.hosts, approved);
    applied.set(host, { enabled, hosts: granted, settings });
    await host.configure(enabled, granted, settings);
    if (enabled && !closed && revisions.get(host) === revision) {
      void host.start().catch((error) => pluginFailed(manifest.id, error));
    }
  };
  const scheduleConfiguration = (host: LookupHost) => {
    const revision = (revisions.get(host) ?? 0) + 1;
    revisions.set(host, revision);
    configuration = configuration.then(() => configure(host, revision)).catch((
      error,
    ) => log.event('lookup_failed', { plugin: host.plugin.id, error }))
      // An enabled source may have work waiting; a disabled one stops its timer.
      .then(() => {
        queues.get(host.plugin.id)?.wake();
        look();
      });
  };
  const unsubscribeState = state.onChange((key, value) => {
    // What counts as missing is another question now.
    if (key === 'lyrics.maxBytes' || key === 'artwork.maxSourceMegabytes') {
      look();
    }
    for (const host of hosts) {
      const prefix = `lookups.plugin.${host.plugin.id}.`;
      if (!key.startsWith(prefix)) continue;
      // Retire existing network authority synchronously at the settings boundary.
      if (key === `${prefix}hosts`) host.revoke('Lookup grant changed');
      if (key === `${prefix}enabled` && value === 'false') {
        host.revoke('Lookup disabled');
      }
      // Only the configuration queue may perform asynchronous stop/configure:
      // an out-of-band disable must not finish after a newer re-enable.
      scheduleConfiguration(host);
    }
  });
  releases.add('settings subscription', unsubscribeState);
  // Settings can start hosts during these awaits. The same acquired releases
  // own startup rollback and normal shutdown, including queued configuration.
  const housekeeping = async () => {
    await store.lookups.purgeFinished(
      Date.now() - await numeric('doneRetentionDays') * 86400000,
    );
    await store.reference.purgeOrphans();
  };
  try {
    await store.lookups.resetActive();
    await housekeeping();
  } catch (error) {
    closed = true;
    await releaseOrThrow(releases, 'Lookup startup rollback failed', { error });
    throw error;
  }
  for (const host of hosts) scheduleConfiguration(host);
  await configuration;

  /** What became of a claimed job, while the store could not take it. Without
   * that it would stay active, and nobody would ever claim it again. */
  const owed = new Map<string, () => Promise<void>>();
  async function settle(job: LookupJob, outcome: LookupOutcome) {
    owed.set(job.plugin, async () => {
      await store.lookups.finish(job.id, outcome);
      // Somebody who follows the proposal has news to read.
      if (
        job.plugin === PUBLISHER &&
        (outcome.state === 'failed' ||
          outcome.state === 'waiting' && outcome.error === FILES_MOVING)
      ) {
        options.notify?.emit(
          ['proposals'],
          { proposals: [job.factsHash] },
          'admins',
        );
      }
    });
    await payOwed(job.plugin);
  }
  async function payOwed(plugin: string) {
    await owed.get(plugin)?.();
    owed.delete(plugin);
  }
  /** Back on the list, as if it had not been claimed. */
  const putBack = (job: LookupJob, error: string, delayMs: number) =>
    settle(job, {
      state: 'waiting',
      notBeforeMs: clock.now() + delayMs,
      error,
      countAttempt: false,
    });
  /** Runs a claimed job. What fails outside of its own work, such as reading the
   * settings, is no attempt of it. */
  async function run(host: LookupHost | undefined, job: LookupJob) {
    try {
      await (host ? execute(host, job) : saveFor(job));
    } catch (error) {
      if (owed.has(job.plugin)) throw error;
      pluginFailed(job.plugin, error);
      // After a stop the next start tries at once, as after a kill.
      await putBack(job, String(error), closed ? 0 : RETRY_MS);
    }
  }
  async function execute(host: LookupHost | undefined, job: LookupJob) {
    const budget = await limits();
    const controller = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, controller.signal]);
    const timer = setTimeout(() => {
      controller.abort(new Error('Lookup job timed out'));
      host?.revoke('Lookup job timed out', false);
    }, budget.timeoutMs);
    try {
      if (closed) throw new LookupRevoked('Runner closed');
      if (!host) {
        await unify(job, signal);
        signal.throwIfAborted();
        await settle(job, { state: 'done' });
        options.notify?.emit(['library'], undefined, 'all');
        options.notify?.emit(['proposals'], undefined, 'admins');
        return;
      }
      const facts = job.entityType === 'album'
        ? await albumFacts(store, job.entityId)
        : await referenceFacts(
          store,
          job.entityType === 'song' ? 'track' : 'artist',
          job.entityId,
        );
      let capability: Capability | undefined;
      if (facts) {
        for (
          const c of host.plugin.manifest!.capabilities
        ) {
          if (
            c.accepts === facts.type &&
            await factsHash(c, facts) === job.factsHash
          ) capability = c;
        }
      }
      if (!facts || !capability) {
        await settle(job, { state: 'done' });
        return;
      }
      if (!isReference(capability) && capability.accepts === 'track') {
        budget.maxBytes = await lyrics.maxBytes();
      }
      if (closed) throw new LookupRevoked('Runner closed');
      await host.start();
      const authority = host.authority;
      signal.throwIfAborted();
      const result = await host.call(capability, facts, budget, signal);
      if ('retryAfter' in result) {
        await settle(job, {
          state: 'waiting',
          notBeforeMs: clock.now() + result.retryAfter * 1000,
          error: result.reason,
          countAttempt: false,
        });
        return;
      }
      if (isReference(capability)) {
        if (!('values' in result)) throw new Error('Expected reference values');
        signal.throwIfAborted();
        authority.signal.throwIfAborted();
        await reference.record(
          capability.accepts,
          job.entityId,
          host.plugin.id,
          capability.provides,
          result.values,
        );
        await settle(job, { state: 'done' });
        return;
      }
      if (!('candidates' in result)) throw new Error('Expected candidates');
      const candidates: CandidateInput[] = [];
      for (const candidate of result.candidates) {
        if (capability.accepts === 'track') {
          const value = candidate.values['track.lyrics']!;
          const song = await store.catalog.forWriting.getSong(
            candidate.target.id,
          );
          if (!song) throw new Error('Candidate target not in catalog');
          candidates.push({
            entityType: 'song',
            entityId: song.id,
            kind: 'lyrics',
            source: host.plugin.id,
            confidence: candidate.confidence,
            // Unlike local text-conflict identity, an online proposal owns all
            // variants and timing. Changing any part creates a new proposal.
            imageHash: await lyricsCollectionHash(value.entries),
            imageExt: 'lyrics',
            libraryId: song.libraryId,
            origin: value.url,
            details: {
              ...candidate.evidence,
              ...(candidate.ids ? { ids: candidate.ids } : {}),
              lyrics: { origin: value.url, entries: value.entries },
            },
          });
          continue;
        }
        const artist = candidate.target.type === 'artist';
        const target = artist
          ? await referenceFacts(store, 'artist', candidate.target.id)
          : await albumFacts(store, candidate.target.id);
        if (!target) throw new Error('Candidate target not in catalog');
        const libraryId = 'library' in target ? target.library.id : null;
        const destination = artist
          ? { path: options.dataDir }
          : (await store.catalog.forWriting.listLibraries()).find((l) =>
            l.id === libraryId
          )!;
        if (!await libraryImagesWritable(destination)) continue;
        const url = candidate.values[capability.provides[0]]!.url;
        const response = await network.fetch(
          authority,
          url,
          { signal },
          budget,
        );
        const contentType =
          response.headers.get('content-type')?.split(';')[0].trim()
            .toLowerCase() ?? '';
        if (!response.ok || !/^image\/[a-z0-9]+$/.test(contentType)) {
          throw new Error('Lookup image response is not an image');
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (artist && !imageHeader(bytes)) {
          throw new Error('Lookup photo bytes are not an image');
        }
        let reference;
        try {
          reference = await writeCandidateImage(
            destination,
            bytes,
            imageExtension(contentType),
          );
        } catch (error) {
          log.event('lookup_failed', { plugin: host.plugin.id, error });
          continue;
        }
        if (!reference) continue;
        authority.signal.throwIfAborted();
        candidates.push({
          entityType: artist ? 'artist' : 'album',
          entityId: target.id,
          kind: 'cover',
          source: host.plugin.id,
          confidence: candidate.confidence,
          imageHash: reference.hash,
          imageExt: reference.ext,
          libraryId,
          origin: url,
          details: {
            ...candidate.evidence,
            ...(candidate.ids ? { ids: candidate.ids } : {}),
          },
        });
      }
      signal.throwIfAborted();
      authority.signal.throwIfAborted();
      const added = await store.candidates.addCandidates(candidates);
      if (added.length) {
        options.notify?.emit(
          ['proposals'],
          { proposals: added.map(({ id }) => id) },
          'admins',
        );
      }
      if (candidates.some((candidate) => candidate.kind === 'cover')) {
        options.notify?.emit(['library'], undefined, 'all');
      }
      await settle(job, { state: 'done' });
    } catch (error) {
      pluginFailed(job.plugin, error);
      const disabled = closed || error instanceof LookupRevoked ||
        (host !== undefined &&
          await state.getTyped(`lookups.plugin.${host.plugin.id}.enabled`) ===
            false);
      const max = await numeric('maxAttempts');
      const delays = await state.getTyped(
        'lookups.retryDelaysSeconds',
      ) as number[];
      const wait = delays[Math.min(job.attempts - 1, delays.length - 1)] ?? 60;
      const outcome: LookupOutcome = disabled
        ? { state: 'waiting', notBeforeMs: clock.now(), countAttempt: false }
        : job.attempts >= max || error instanceof PublicationRefusedError
        ? { state: 'failed', error: String(error) }
        : {
          state: 'waiting',
          notBeforeMs: clock.now() + wait * 1000,
          error: String(error),
        };
      await settle(job, outcome);
    } finally {
      clearTimeout(timer);
    }
  }
  const unsubscribeNotify = options.notify?.subscribe((types) => {
    if (types.includes('database')) look();
  });
  if (unsubscribeNotify) releases.add('notify subscription', unsubscribeNotify);
  releases.add('new looks', store.lookups.onLook(look));
  const reference = createReference({
    store,
    state,
    now: options.now,
    async providers(type) {
      await configuration;
      const result: ReferenceProvider[] = [];
      for (const host of hosts) {
        // One which failed is started again by its next job.
        if (!intake.allowed(host)) continue;
        for (const capability of host.plugin.manifest!.capabilities) {
          if (isReference(capability) && capability.accepts === type) {
            result.push({ plugin: host.plugin.id, capability });
          }
        }
      }
      return result;
    },
    async enqueue(
      type: ReferenceType,
      id: string,
      providers: ReferenceProvider[],
      missing,
    ) {
      if (closed || !providers.length) return;
      const facts = await referenceFacts(store, type, id);
      if (!facts) return;
      const jobs: (LookupInput & { names: ReferenceName[] })[] = [];
      for (const { plugin, capability } of providers) {
        if (
          await state.getTyped(`lookups.plugin.${plugin}.enabled`) === false
        ) continue;
        const has = (name: string) => {
          const prefix = `${type}.id.`;
          return name.startsWith(prefix) &&
            Boolean(facts.ids[name.slice(prefix.length)]);
        };
        if (!capability.requires.every(has)) continue;
        jobs.push({
          plugin,
          entityType: type === 'track' ? 'song' : 'artist',
          entityId: id,
          factsHash: await factsHash(capability, facts),
          mode: 'all',
          names: capability.provides.filter((name) =>
            !missing || missing.names.includes(name)
          ),
        });
      }
      if (closed) return;
      if (!missing) await store.lookups.enqueue(jobs);
      else {
        await store.lookups.enqueueReference(type, id, jobs, missing.cutoffMs);
      }
    },
  });
  /** Jobs of the core save what somebody accepted. */
  async function saveFor(job: LookupJob) {
    const candidate = await store.candidates.byId(job.factsHash);
    await save({
      libraryId: candidate?.entityType === 'artist'
        ? async () =>
          (await store.catalog.artistFolder(candidate.entityId))?.libraryId ??
            null
        : candidate?.libraryId ?? null,
      albumId: candidate?.entityType === 'album' ? candidate.entityId : null,
      work: () => execute(undefined, job),
      refused: () => putBack(job, FILES_MOVING, MOVING_RETRY_MS),
    });
  }
  for (const host of [undefined, ...hosts]) {
    const plugin = host?.plugin.id ?? 'core.unify';
    queues.set(
      plugin,
      createJobQueue<LookupJob>({
        ready: () => configuration,
        available: () =>
          !host ||
          (host.plugin.manifest !== undefined && host.state !== 'disabled' &&
            host.state !== 'stopping'),
        async claim(nowMs) {
          await payOwed(plugin);
          return await store.lookups.claimNext(plugin, nowMs);
        },
        nextDue: () => store.lookups.nextDue(plugin),
        execute: (job) => run(host, job),
        failed: (error) => log.event('lookup_failed', { plugin, error }),
        clock,
      }),
    );
  }
  const closeQueues = () =>
    Promise.all([...queues.values()].map((queue) => queue.close()));
  releases.add('lookup timers', () => void closeQueues());
  releases.add(
    'enqueued jobs',
    store.lookups.onEnqueued((plugin) => queues.get(plugin)?.wake()),
  );
  let cleanup = Promise.resolve();
  const daily = setInterval(() => {
    cleanup = cleanup.then(housekeeping).then(look, reportFailure);
  }, 86400000);
  releases.add('housekeeping timer', () => clearInterval(daily));
  releases.add('runner work', async () => {
    await Promise.all([requests, intake.settled(), cleanup, closeQueues()]);
  }, 30);
  // Work kept from before the start, and jobs a stop had interrupted.
  for (const queue of queues.values()) queue.wake();
  started = true;
  // Whatever a stop has left to look at, or a new source.
  look();
  let closing: Promise<void> | undefined;
  return {
    hosts,
    /** A projection of the existing hosts, not a second lifecycle registry. */
    async list() {
      await configuration;
      return hosts.map((host) => {
        const { id, dir, manifest } = host.plugin;
        const prefix = `lookups.plugin.${id}`;
        return {
          id,
          name: manifest?.name ?? id,
          ...(manifest ? { version: manifest.version } : {}),
          origin: dirname(dir) === resolve(options.dataDir, 'plugins/lookups')
            ? 'override' as const
            : 'builtin' as const,
          state: host.state,
          ...(host.error === undefined ? {} : { error: host.error }),
          capabilities: structuredClone(manifest?.capabilities ?? []),
          network: {
            requestedHosts: (manifest?.network.hosts ?? []).map((host) => ({
              host,
              ...(manifest?.network.reason === undefined
                ? {}
                : { reason: manifest.network.reason }),
              ...(manifest
                ? { ratePerMinute: manifest.network.ratePerMinute }
                : {}),
            })),
            approvedHosts: host.approvedHosts,
          },
          settingKeys: [
            `${prefix}.enabled`,
            `${prefix}.hosts`,
            ...Object.keys(manifest?.settings ?? {}).map((key) =>
              `${prefix}.settings.${key}`
            ),
          ],
          discovery: 'startup' as const,
        };
      });
    },
    reference: {
      get: reference.get,
      refresh: reference.refresh,
      similarTracks: reference.similarTracks,
      topTracks: reference.topTracks,
      similarArtists: reference.similarArtists,
      artistByName: reference.artistByName,
      radio: reference.radio,
    },
    /** Looks for what is missing among everything scans and settings changed. */
    afterScan: intake.look,
    request(target: LookupTarget, _mode: 'all') {
      const task = requests.then(() => intake.request(target));
      requests = task.catch(reportFailure);
      return task;
    },
    close() {
      if (closing) return closing;
      const completion = Promise.withResolvers<void>();
      closing = completion.promise;
      closed = true;
      shutdown.abort(new Error('Lookup runner closed'));
      void releaseOrThrow(releases, 'Lookup runner shutdown failed').then(
        () => completion.resolve(),
        completion.reject,
      );
      return closing;
    },
  };
}
