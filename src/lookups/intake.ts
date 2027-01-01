// Decides what the sources are asked about. Whoever changes something records in
// the store what has to be looked at. A pass works that list off in small sets,
// each together with the jobs that follow from it. So whatever waits is merged,
// and a stop loses nothing.
import type { Library } from '../library.ts';
import type { Lyrics } from '../lyrics.ts';
import type { Log } from '../logging.ts';
import type { SettingValue } from '../settings-schema.ts';
import type { State } from '../state.ts';
import type { EntityType } from '../store/candidates.ts';
import type { Store } from '../store/index.ts';
import type { Forgotten, LookupInput, LookupSource } from '../store/lookups.ts';
import {
  artworkSourceMaxBytes,
  imageHash,
  libraryImagesWritable,
  pictureSignature,
} from '../images.ts';
import { type AlbumFacts, albumsFacts, factsHash } from './album-facts.ts';
import type { LookupHost } from './host.ts';
import {
  type CandidateCapability,
  isReference,
  type Manifest,
} from './manifest.ts';
import type { QueueClock } from './queue.ts';
import {
  type ArtistFacts,
  artistFacts,
  type TrackFacts,
  trackFacts,
} from './reference-facts.ts';

export interface LookupTarget {
  type: 'album' | 'song' | 'library' | 'artist';
  id: string;
}
/** A source's settings as they were last applied. */
export interface SourceSettings {
  enabled: boolean;
  /** The hosts it asks for and was granted. */
  hosts: string[];
  settings: Record<string, SettingValue | undefined>;
}
type Facts = AlbumFacts | ArtistFacts | TrackFacts;

/** Songs, albums or artists looked at together, between which other requests
 * are answered. */
const TOGETHER = 200;
/** A lookup which failed is tried again after a day. */
const RETRY_AFTER_MS = 86400000;
/** The order in which items are looked at, with their name in a manifest. */
const ACCEPTED = { album: 'album', artist: 'artist', song: 'track' } as const;
const TYPES = Object.keys(ACCEPTED) as EntityType[];

/** What a source can find for items of this type. */
export function capabilitiesFor(
  manifest: Manifest | undefined,
  type: EntityType,
): CandidateCapability[] {
  return (manifest?.capabilities ?? []).flatMap((capability) =>
    !isReference(capability) && capability.accepts === ACCEPTED[type]
      ? [capability]
      : []
  );
}

/** Whether a source's settings let it work at all. */
export function permitted(
  manifest: Manifest | undefined,
  settings: SourceSettings | undefined,
): boolean {
  return manifest !== undefined && settings?.enabled === true &&
    (!manifest.network.hosts.length || settings.hosts.length > 0);
}

/** Whether the item has every ID which the capability needs. */
export function meetsRequirements(
  { requires }: Pick<CandidateCapability, 'requires'>,
  facts: Facts,
): boolean {
  // Albums have no IDs yet, and chaining lookups is a later item.
  if (facts.type === 'album') return !requires.length;
  const ids: Record<string, Record<string, string>> = facts.type === 'artist'
    ? { artist: facts.ids }
    : { track: facts.ids, artist: facts.artistIds };
  return requires.every((name) => {
    const [, type, id] = /^(\w+)\.id\.(.+)$/.exec(name) ?? [];
    return Boolean(ids[type]?.[id]);
  });
}

/** Which earlier results of a source don't count any more, or null if it has
 * already looked at everything as it is now. */
export function forgottenResults(
  known: LookupSource | undefined,
  current: Omit<LookupSource, 'owes'>,
): Forgotten | null {
  if (!known) return 'nothing';
  if (known.version !== current.version) return 'answers';
  if (known.configuration !== current.configuration) return 'failures';
  return known.owes ? 'nothing' : null;
}

export function createLookupIntake(options: {
  store: Store;
  state: Pick<State, 'getTyped'>;
  library: Library;
  lyrics: Pick<Lyrics, 'missing' | 'maxBytes'>;
  hosts: LookupHost[];
  settings: ReadonlyMap<LookupHost, SourceSettings>;
  /** Settles once pending changes of the sources are applied. */
  ready: () => Promise<unknown>;
  closed: () => boolean;
  clock: QueueClock;
  log: Log;
}) {
  const { store, library, hosts, closed, log } = options;
  const takes = (host: LookupHost, type: EntityType) =>
    capabilitiesFor(host.plugin.manifest, type).length > 0;
  const allowed = (host: LookupHost) =>
    permitted(host.plugin.manifest, options.settings.get(host));
  const canWork = (host: LookupHost) =>
    allowed(host) && host.state !== 'failed';
  const whoCanWork = () => JSON.stringify(hosts.map(canWork));
  /** Sources which should work and didn't when they were last needed. */
  const crashed = new Set<LookupHost>();

  async function writable(id: string): Promise<boolean> {
    const found = (await store.catalog.forWriting.listLibraries()).find((l) =>
      l.id === id
    );
    try {
      return found !== undefined && await libraryImagesWritable(found);
    } catch (error) {
      // For example a drive which is away: as good as read-only until it's back.
      log.event('lookup_failed', { plugin: 'runner', error });
      return false;
    }
  }

  /** Which of these items lack what a source could find. Files because of
   * which others don't are remembered, also if no scan has seen them yet:
   * otherwise nobody would notice when they go. `scanned` are those
   * of which the last scan knows best. Whoever else asks may come long after
   * it, for example when a source is switched on. */
  async function missing(
    type: EntityType,
    ids: string[],
    scanned: ReadonlySet<string>,
  ): Promise<string[]> {
    if (type !== 'song') {
      const { missing, files } = type === 'album'
        ? await library.albumCoversMissing(ids)
        : await library.artistPhotosMissing(
          await store.catalog.performers(ids),
        );
      await store.catalog.rememberPictures(
        await Promise.all(files.map(async (path) => ({
          path,
          signature: await pictureSignature(path),
        }))),
        { [`${type}s`]: ids.filter((id) => !missing.has(id)) },
      );
      return [...missing];
    }
    const { known = [], others = [] } = Object.groupBy(
      ids,
      (id) => scanned.has(id) ? 'known' : 'others',
    );
    const found = [
      await options.lyrics.missing(known, true),
      await options.lyrics.missing(others),
    ];
    await store.catalog.rememberLyrics(
      found.flatMap(({ unrecorded }) => unrecorded),
    );
    return found.flatMap(({ missing }) => [...missing]);
  }

  function factsOf(
    type: EntityType,
    ids: string[],
  ): Promise<Map<string, Facts>> {
    if (type === 'album') return albumsFacts(store, ids);
    return (type === 'artist' ? artistFacts : trackFacts)(store, ids);
  }

  /** What to ask about these items, and the libraries whose albums must wait
   * because a cover could not be kept there. */
  async function jobsFor(
    type: EntityType,
    wanted: ReadonlyMap<string, LookupHost[]>,
    ids: string[],
    mode: LookupInput['mode'],
  ): Promise<{ jobs: LookupInput[]; unwritable: string[] }> {
    const jobs: LookupInput[] = [];
    if (!ids.length) return { jobs, unwritable: [] };
    const libraries = new Map<string, boolean>();
    for (const [id, facts] of await factsOf(type, ids)) {
      if (facts.type === 'album') {
        const { id: libraryId } = facts.library;
        if (!libraries.has(libraryId)) {
          libraries.set(libraryId, await writable(libraryId));
        }
        if (!libraries.get(libraryId)) continue;
      }
      for (const host of wanted.get(id)!) {
        for (const capability of capabilitiesFor(host.plugin.manifest, type)) {
          if (!meetsRequirements(capability, facts)) continue;
          jobs.push({
            plugin: host.plugin.id,
            entityType: type,
            entityId: id,
            factsHash: await factsHash(capability, facts),
            mode,
          });
        }
      }
    }
    return {
      jobs,
      unwritable: [...libraries].flatMap(([id, able]) => able ? [] : [id]),
    };
  }

  /** What decides which answers a source gives, apart from its version. */
  async function configurationOf(host: LookupHost): Promise<string> {
    const { hosts = [], settings = {} } = options.settings.get(host) ?? {};
    const facts = {
      capabilities: TYPES.flatMap((type) =>
        capabilitiesFor(host.plugin.manifest, type)
      ),
      hosts: hosts.toSorted(),
      settings,
      // These decide what counts as missing.
      ...(takes(host, 'artist')
        ? { photoBytes: await artworkSourceMaxBytes(options.state) }
        : {}),
      ...(takes(host, 'song')
        ? { lyricsBytes: await options.lyrics.maxBytes() }
        : {}),
    };
    return await imageHash(new TextEncoder().encode(JSON.stringify(facts)));
  }

  /** One which failed is tried again, but nobody waits for it: `missedWork`
   * tells once it is ready. */
  async function starts(host: LookupHost, retry: boolean): Promise<boolean> {
    if (host.state !== 'failed') {
      return await host.start().then(() => true, () => false);
    }
    if (retry) void host.start().catch(() => {});
    return false;
  }

  /** The sources which can work now. Those which are new, or missed something,
   * get the whole library to look at. The others will have missed something. */
  async function workingSources(retry: boolean): Promise<LookupHost[]> {
    const known = new Map(
      (await store.lookups.sources()).map((source) => [source.plugin, source]),
    );
    const working: LookupHost[] = [];
    const paused: Omit<LookupSource, 'owes'>[] = [];
    for (const host of hosts) {
      const { id: plugin, manifest } = host.plugin;
      if (!manifest || !TYPES.some((type) => takes(host, type))) continue;
      const row = known.get(plugin);
      known.delete(plugin);
      const current = {
        plugin,
        version: manifest.version,
        configuration: await configurationOf(host),
      };
      if (!allowed(host)) {
        crashed.delete(host);
        // Switched on again, its failures from before don't count.
        if (!row?.owes || row.configuration !== '') {
          paused.push({ ...current, ...row, configuration: '' });
        }
      } else if (await starts(host, retry)) {
        crashed.delete(host);
        working.push(host);
        const forget = forgottenResults(row, current);
        if (forget) await store.lookups.beginSource(current, forget);
      } else {
        crashed.add(host);
        if (!row?.owes) paused.push(row ?? current);
      }
    }
    // Plugins which were removed, or whose manifest can't be read.
    for (const row of known.values()) if (!row.owes) paused.push(row);
    await store.lookups.pauseSources(paused);
    return working;
  }

  /** Albums of a library which couldn't be written to, and now can. */
  async function resumeLibraries(): Promise<void> {
    const waiting = await store.lookups.waitingLibraries();
    if (!waiting.length) return;
    const libraries = await store.catalog.forWriting.listLibraries();
    for (const id of waiting) {
      if (!libraries.some((l) => l.id === id) || await writable(id)) {
        await store.lookups.finishWaiting(id);
      }
    }
  }

  async function pass(): Promise<void> {
    await options.ready();
    if (closed()) return;
    await store.lookups.retryFailures(options.clock.now() - RETRY_AFTER_MS);
    await store.lookups.catchUp();
    await resumeLibraries();
    let working: LookupHost[] = [];
    let seen: string | undefined;
    for (const type of TYPES) {
      for (;;) {
        if (closed()) return;
        const able = whoCanWork();
        if (able !== seen) {
          const retry = seen === undefined;
          seen = able;
          working = await workingSources(retry);
          await store.lookups.dropLooks(
            TYPES.filter((type) => !working.some((host) => takes(host, type))),
          );
        }
        const batch = await store.lookups.looks(type, TOGETHER);
        // One may have failed while another was started.
        if (whoCanWork() !== seen) continue;
        if (!batch.looks.length) break;
        const wanted = new Map<string, LookupHost[]>();
        const scanned = new Set<string>();
        for (const { id, plugins, ...look } of batch.looks) {
          if (look.scanned) scanned.add(id);
          const sources = working.filter((host) =>
            takes(host, type) &&
            (plugins.includes('') || plugins.includes(host.plugin.id))
          );
          if (sources.length) wanted.set(id, sources);
        }
        const { jobs, unwritable } = await jobsFor(
          type,
          wanted,
          await missing(type, [...wanted.keys()], scanned),
          'missing',
        );
        if (closed()) return;
        await store.lookups.finishLooks(batch, jobs, unwritable);
      }
    }
  }

  let running: Promise<void> | undefined;
  let again = false;
  async function passes(): Promise<void> {
    try {
      while (again && !closed()) {
        again = false;
        await pass();
      }
    } finally {
      running = undefined;
    }
  }

  async function* targetIds(
    type: EntityType,
    target: LookupTarget,
  ): AsyncGenerator<string> {
    if (target.type === 'artist' || type === 'artist') {
      if (type !== 'artist') return;
      if (target.type === 'artist') yield target.id;
      else if (target.type === 'library') {
        yield* await library.artistIds(target.id);
      }
    } else if (target.type === type) {
      yield target.id;
    } else if (target.type === 'song') {
      const song = await library.getSong(target.id);
      if (song?.albumId) yield song.albumId;
    } else if (target.type === 'album') {
      for (const { id } of (await library.getAlbum(target.id))?.songs ?? []) {
        yield id;
      }
    } else {
      for (let offset = 0;; offset += TOGETHER) {
        const page = type === 'album'
          ? await library.listAlbums({
            sort: 'name',
            offset,
            size: TOGETHER,
            folderId: target.id,
          })
          : (await library.songsPage({
            sort: 'name',
            offset,
            limit: TOGETHER,
            folderId: target.id,
          })).rows;
        for (const { id } of page) yield id;
        if (page.length < TOGETHER) break;
      }
    }
  }

  return {
    allowed,
    /** Works off everything there is to look at. Settles when it is done, also
     * with what is added in the meantime. */
    look(): Promise<void> {
      again = true;
      return running ??= passes();
    },
    /** Whether a source was needed while it had failed. */
    missedWork: (host: LookupHost): boolean => crashed.has(host),
    /** Asks every source which is switched on, whatever is there already. */
    async request(target: LookupTarget): Promise<void> {
      await options.ready();
      for (const type of TYPES) {
        const sources = hosts.filter((host) =>
          host.state !== 'disabled' && takes(host, type)
        );
        if (!sources.length) continue;
        let wanted = new Map<string, LookupHost[]>();
        const ask = async () => {
          const { jobs } = await jobsFor(
            type,
            wanted,
            [...wanted.keys()],
            'all',
          );
          wanted = new Map();
          if (!closed()) await store.lookups.enqueue(jobs);
        };
        for await (const id of targetIds(type, target)) {
          if (closed()) return;
          wanted.set(id, sources);
          if (wanted.size >= TOGETHER) await ask();
        }
        await ask();
      }
    },
    /** Joins a pass which is under way. */
    async settled(): Promise<void> {
      await running?.catch(() => {});
    },
  };
}
