import type { Store } from '../store/index.ts';
import { createReleaseSet, releaseOrThrow } from '../releases.ts';
import { dirname, resolve } from 'node:path';
import type {
  LookupInput,
  LookupJob,
  LookupOutcome,
} from '../store/lookups.ts';
import type { CandidateInput } from '../store/candidates.ts';
import type { State } from '../state.ts';
import type { SettingValue } from '../settings-schema.ts';
import { createLibrary, type Library } from '../library.ts';
import {
  declareImageDownload,
  imageExtension,
  imageHash,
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
import type { ScanService } from '../scan.ts';
import {
  type Capability,
  discoverLookups,
  HOST_PATTERN,
  isReference,
} from './manifest.ts';
import {
  type ArtistFacts,
  referenceFacts,
  type TrackFacts,
} from './reference-facts.ts';
import { createReference, type ReferenceProvider } from '../reference.ts';
import type { ReferenceType } from '../reference-types.ts';
import { imageHeader } from '../image-header.ts';
import { LookupHost, LookupRevoked } from './host.ts';
import { createJobQueue, type QueueClock, systemClock } from './queue.ts';
import { readDirect } from '../artwork-sources.ts';
import { createLyrics, lyricsCollectionHash } from '../lyrics.ts';
import {
  createLookupNetwork,
  intersectHosts,
  type LookupNetwork,
} from './net.ts';

export interface AlbumFacts {
  contract: 1;
  type: 'album';
  id: string;
  name: string | null;
  folderName: string;
  albumArtist: string | null;
  artistKind: string;
  year: number | null;
  library: { id: string; name: string };
  discCount: number;
  tracks: Record<string, unknown>[];
  ids: Record<string, string>;
}
export async function albumFacts(
  store: Store,
  id: string,
): Promise<AlbumFacts | null> {
  const result = await store.catalog.getAlbum(id);
  if (!result || !result.songs.length) return null;
  const library = (await store.catalog.listLibraries()).find((l) =>
    l.id === result.songs[0].libraryId
  );
  if (!library) return null;
  const { album, songs } = result;
  return {
    contract: 1,
    type: 'album',
    id,
    name: album.name,
    folderName: album.folderName,
    albumArtist: album.artistName,
    artistKind: album.artistKind,
    year: album.year,
    library: { id: library.id, name: library.name },
    discCount: new Set(songs.map((s) => s.disc ?? 1)).size,
    tracks: songs.map((s) => ({
      id: s.id,
      title: s.title,
      artist: s.artistName,
      albumId: s.albumId,
      disc: s.disc,
      track: s.track,
      durationMs: s.durationMs,
      year: s.year,
      genre: s.genre,
      ids: {},
    })),
    ids: {},
  };
}
export async function factsHash(
  capability: Capability,
  facts: AlbumFacts | ArtistFacts | TrackFacts,
): Promise<string> {
  return await imageHash(
    new TextEncoder().encode(
      JSON.stringify({ capability: capability.id, facts }),
    ),
  );
}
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
  now?: () => number;
  /** Decides when a waiting job may run. */
  clock?: QueueClock;
}) {
  const { store, state } = options;
  const clock = options.clock ?? systemClock;
  declareImageDownload(state);
  const lyrics = createLyrics(store, state);
  const log = options.log ?? scopedLog('lookups');
  const library = options.library ??
    createLibrary(store, undefined, { dataDir: options.dataDir });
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
    const host = new LookupHost(p, network, {
      log,
      onStateChange: () =>
        options.notify?.emit(['plugins'], { plugins: [p.id] }, 'admins'),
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
  let intake = Promise.resolve();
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
    await host.configure(
      enabled,
      intersectHosts(manifest.network.hosts, approved),
      settings,
    );
    if (enabled && !closed && revisions.get(host) === revision) {
      void host.start().catch((error) =>
        log.event('lookup_failed', { plugin: manifest.id, error })
      );
    }
  };
  const scheduleConfiguration = (host: LookupHost) => {
    const revision = (revisions.get(host) ?? 0) + 1;
    revisions.set(host, revision);
    configuration = configuration.then(() => configure(host, revision)).catch((
      error,
    ) => log.event('lookup_failed', { plugin: host.plugin.id, error }))
      // An enabled source may have work waiting; a disabled one stops its timer.
      .then(() => queues.get(host.plugin.id)?.wake());
  };
  const unsubscribeState = state.onChange((key, value) => {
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
    await store.lookups.purgeDone(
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

  async function enqueue(
    mode: 'missing' | 'all',
    target?: { type: 'album' | 'song' | 'library' | 'artist'; id: string },
  ) {
    if (closed) return;
    await configuration;
    const accepts = (type: 'album' | 'artist' | 'track') =>
      hosts.some((host) =>
        host.state !== 'disabled' &&
        host.plugin.manifest?.capabilities.some((c) =>
          !isReference(c) && c.accepts === type
        )
      );
    if (!accepts('album') && !accepts('artist') && !accepts('track')) return;
    let ids: string[];
    if (!accepts('album') || target?.type === 'artist') ids = [];
    else if (target?.type === 'album') ids = [target.id];
    else if (target?.type === 'song') {
      const song = await library.getSong(target.id);
      ids = song?.albumId ? [song.albumId] : [];
    } else {
      ids = [];
      for (let offset = 0;; offset += 100) {
        const page = await library.listAlbums({
          sort: 'name',
          offset,
          size: 100,
          ...(target ? { folderId: target.id } : {}),
        });
        ids.push(...page.map((a) => a.id));
        if (page.length < 100) break;
      }
    }
    const jobs: LookupInput[] = [];
    const writable = new Map<string, boolean>();
    const libraries = await store.catalog.listLibraries();
    for (const id of ids) {
      if (closed) return;
      const facts = await albumFacts(store, id);
      if (!facts) continue;
      if (!writable.has(facts.library.id)) {
        writable.set(
          facts.library.id,
          await libraryImagesWritable(
            libraries.find((l) => l.id === facts.library.id)!,
          ),
        );
      }
      if (!writable.get(facts.library.id)) continue;
      if (mode === 'missing') {
        if (await library.albumCoverPath(id)) continue;
        let embedded = false;
        for (const track of facts.tracks) {
          if (
            await library.embeddedCover(String(track.id), Infinity, readDirect)
          ) {
            embedded = true;
            break;
          }
        }
        if (embedded) continue;
      }
      for (const host of hosts) {
        if (!host.plugin.manifest || host.state === 'disabled') continue;
        for (const capability of host.plugin.manifest.capabilities) {
          // L4 parses dependency vocabulary; chaining is deliberately outside this item.
          if (
            isReference(capability) || capability.accepts !== 'album' ||
            capability.requires.length
          ) continue;
          jobs.push({
            plugin: host.plugin.id,
            entityType: 'album',
            entityId: id,
            factsHash: await factsHash(capability, facts),
            mode,
          });
        }
      }
      if (jobs.length >= 100) await store.lookups.enqueue(jobs.splice(0));
    }
    const artists = !accepts('artist')
      ? []
      : target?.type === 'artist'
      ? [target.id]
      : target && target.type !== 'library'
      ? []
      : await library.artistIds(target?.id);
    for (const id of artists) {
      if (closed) return;
      const facts = await referenceFacts(store, 'artist', id);
      if (
        !facts || (mode === 'missing' && !await library.artistPhotoMissing(id))
      ) continue;
      for (const host of hosts) {
        if (!host.plugin.manifest || host.state === 'disabled') continue;
        for (const capability of host.plugin.manifest.capabilities) {
          if (isReference(capability) || capability.accepts !== 'artist') {
            continue;
          }
          if (
            !capability.requires.every((name) =>
              name.startsWith('artist.id.') &&
              Boolean(facts.ids[name.slice('artist.id.'.length)])
            )
          ) continue;
          jobs.push({
            plugin: host.plugin.id,
            entityType: 'artist',
            entityId: id,
            factsHash: await factsHash(capability, facts),
            mode,
          });
        }
      }
    }
    // Missing means the shared reader has no usable local or strong proposal.
    // Explicit requests still acquire candidates regardless of displayed lyrics.
    if (accepts('track') && target?.type !== 'artist') {
      const tracks = async function* () {
        if (target?.type === 'song') {
          yield target.id;
        } else if (target?.type === 'album') {
          for (const song of (await library.getAlbum(target.id))?.songs ?? []) {
            yield song.id;
          }
        } else {
          for (let offset = 0;; offset += 100) {
            const page = await library.songsPage({
              sort: 'name',
              offset,
              limit: 100,
              ...(target ? { folderId: target.id } : {}),
            });
            for (const song of page.rows) yield song.id;
            if (page.rows.length < 100) break;
          }
        }
      };
      for await (const id of tracks()) {
        if (closed) return;
        if (mode === 'missing' && (await lyrics.bySongId(id)).length) continue;
        const facts = await referenceFacts(store, 'track', id);
        if (!facts || facts.type !== 'track') continue;
        for (const host of hosts) {
          if (!host.plugin.manifest || host.state === 'disabled') continue;
          for (const capability of host.plugin.manifest.capabilities) {
            if (isReference(capability) || capability.accepts !== 'track') {
              continue;
            }
            if (
              !capability.requires.every((name) =>
                name.startsWith('track.id.')
                  ? Boolean(facts.ids[name.slice('track.id.'.length)])
                  : name.startsWith('artist.id.') &&
                    Boolean(facts.artistIds[name.slice('artist.id.'.length)])
              )
            ) continue;
            jobs.push({
              plugin: host.plugin.id,
              entityType: 'song',
              entityId: id,
              factsHash: await factsHash(capability, facts),
              mode,
            });
          }
        }
        if (jobs.length >= 100) await store.lookups.enqueue(jobs.splice(0));
      }
    }
    if (!closed && jobs.length) await store.lookups.enqueue(jobs);
  }
  const queueIntake = (
    mode: 'missing' | 'all',
    target?: { type: 'album' | 'song' | 'library' | 'artist'; id: string },
  ) => {
    const task = intake.then(() => enqueue(mode, target));
    intake = task.catch((error) =>
      log.event('lookup_failed', { plugin: 'runner', error })
    );
    return task;
  };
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
        await store.lookups.finish(job.id, { state: 'done' });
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
        await store.lookups.finish(job.id, { state: 'done' });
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
        await store.lookups.finish(job.id, {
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
        await store.lookups.finish(job.id, { state: 'done' });
        return;
      }
      if (!('candidates' in result)) throw new Error('Expected candidates');
      const candidates: CandidateInput[] = [];
      for (const candidate of result.candidates) {
        if (capability.accepts === 'track') {
          const value = candidate.values['track.lyrics']!;
          const song = await store.catalog.getSong(candidate.target.id);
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
          : (await store.catalog.listLibraries()).find((l) =>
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
      await store.lookups.finish(job.id, { state: 'done' });
    } catch (error) {
      log.event('lookup_failed', { plugin: job.plugin, error });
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
      await store.lookups.finish(job.id, outcome);
      if (!host && outcome.state === 'failed') {
        options.notify?.emit(
          ['proposals'],
          { proposals: [job.factsHash] },
          'admins',
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }
  const unsubscribeNotify = options.notify?.subscribe((types) => {
    if (types.includes('database')) void queueIntake('missing').catch(() => {});
  });
  if (unsubscribeNotify) releases.add('notify subscription', unsubscribeNotify);
  const reference = createReference({
    store,
    state,
    now: options.now,
    async providers(type) {
      const result: ReferenceProvider[] = [];
      for (const host of hosts) {
        if (
          !host.plugin.manifest ||
          await state.getTyped(`lookups.plugin.${host.plugin.id}.enabled`) ===
            false
        ) continue;
        for (const capability of host.plugin.manifest.capabilities) {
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
    ) {
      if (closed || !providers.length) return;
      const facts = await referenceFacts(store, type, id);
      if (!facts) return;
      const jobs: LookupInput[] = [];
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
        });
      }
      if (!closed) await store.lookups.enqueue(jobs);
    },
  });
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
        claim: (nowMs) => store.lookups.claimNext(plugin, nowMs),
        nextDue: () => store.lookups.nextDue(plugin),
        execute: (job) => execute(host, job),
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
    cleanup = cleanup.then(housekeeping).catch((error) =>
      log.event('lookup_failed', { plugin: 'runner', error })
    );
  }, 86400000);
  releases.add('housekeeping timer', () => clearInterval(daily));
  releases.add('runner work', async () => {
    await Promise.all([intake, cleanup, closeQueues()]);
  }, 30);
  // Work kept from before the start, and jobs a stop had interrupted.
  for (const queue of queues.values()) queue.wake();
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
    afterScan: () => queueIntake('missing'),
    request(
      target: { type: 'album' | 'song' | 'library' | 'artist'; id: string },
      mode: 'all',
    ) {
      return queueIntake(mode, target);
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
