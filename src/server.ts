// main.ts — load config, open DB, seed the first-boot user, scan the library
// sources into the catalog, boot the core tree + glob layers, serve the facade
// on the process default listen plus one Deno.serve per distinct actual extra
// port the layers' claims map to (src/binds.ts). Layers get the injected
// service bag — never a DuckDB handle or deployment credentials.
import { pathfinder } from '@pathfinder/pathfinder';
import { loadConfig } from './config.ts';
import { openStore } from './store/index.ts';
import { seedFirstUser } from './users.ts';
import { createProposalCheck } from './proposal-check.ts';
import { createSaveCheck } from './save-check.ts';
import { createScan } from './scan.ts';
import { createAuthentication } from './authentication.ts';
import { createLibraries } from './libraries.ts';
import { createLibraryUpload, createTurns } from './library-upload.ts';
import { createRelocations } from './relocate.ts';
import { createTurn } from './turn.ts';
import { createMoveQueue } from './move-queue.ts';
import { createNameSuggestions } from './name-suggestions.ts';
import { createCleanupFiles } from './cleanup-session.ts';
import { createLibrary } from './library.ts';
import { createFolders } from './folders.ts';
import { createLyrics } from './lyrics.ts';
import { createAnnotation } from './annotation.ts';
import { createListens } from './listens.ts';
import { createIdentity } from './identity.ts';
import { createPlaylists } from './playlists.ts';
import { createQueueExpansion } from './queue-expansion.ts';
import { createRadio } from './radio.ts';
import { createRadioRelay } from './radio-relay.ts';
import { createRadioSource } from './radio-source.ts';
import { createPlaybackSource } from './playback-source.ts';
import { createShares } from './shares.ts';
import { createPodcasts } from './podcasts.ts';
import { createPodcastProgress } from './podcast-progress.ts';
import { createPodcastReports } from './podcast-reports.ts';
import { createNetwork } from './lookups/net.ts';
import { createClientQueue } from './clientqueue.ts';
import { createBookmarks } from './bookmarks.ts';
import { createNowPlaying } from './nowplaying.ts';
import { createStream } from './stream.ts';
import { createFileSource } from './file-source.ts';
import { createZip } from './zip.ts';
import { ownResponseBody } from './response-body.ts';
import { createMedia } from './media.ts';
import { createArtwork } from './artwork.ts';
import { createArtworkBackground } from './artwork/background.ts';
import { createOutputs, type Outputs } from './player.ts';
import { createPersistence } from './persistence.ts';
import { createPlayers } from './players.ts';
import {
  createPlaybackReports,
  type PlaybackReports,
} from './playback-reports.ts';
import { createQueueResolver } from './queue-source.ts';
import { createNotify } from './notify.ts';
import { createState } from './state.ts';
import { createPublicAddress } from './public-address.ts';
import { createSettings } from './settings.ts';
import { createPreferences } from './preferences.ts';
import { createPlugins } from './plugins.ts';
import { createDecisions } from './decisions.ts';
import { createLookupRunner } from './lookups/runner.ts';
import { createAirplayBoot } from './boots/airplay.ts';
import { createAirplayDiscovery } from './boots/airplay-mdns.ts';
import { createAirplayDevices } from './boots/airplay-device.ts';
import { createOutputAdmission } from './output-admission.ts';
import { createSpeakers } from './speakers.ts';
import { createSecrets } from './secrets.ts';
import { createSpeakerCredentials } from './speaker-credentials.ts';
import { createHats, type Hats } from './hats.ts';
import { createHatServices } from './hat-service.ts';
import { createHatDataService } from './hat-data.ts';
import { createBinds, createPortMapping } from './binds.ts';
import { createListenManager } from './listen-manager.ts';
import { scopedLog } from './logging.ts';
import { appLogger, configureLogging } from './logging.ts';
import { createServerStatus } from './server-status.ts';
import { shutdownNativeLogging } from './boots/raop-ffi.ts';
import { createSetup } from './setup.ts';
import { acceptsHtml } from './facade.ts';
import { createWebAssets } from './web-assets.ts';
import { createTermination, type ScheduleFatalTimeout } from './restart.ts';
import type { Log } from './logging.ts';
import { acquireHeartbeat } from './heartbeat.ts';
import {
  createReleaseSet,
  releaseOrThrow,
  type ReleaseSet,
} from './releases.ts';

interface ServerOptions {
  env?: Record<string, string>;
  exit?: (code: number) => void;
  scheduleFatalTimeout?: ScheduleFatalTimeout;
  setupLog?: Log;
  openStore?: typeof openStore;
  /** Test fault boundary, after ownership is registered, before the next await. */
  acquired?: (name: string) => void;
}

export async function startServer(options: ServerOptions = {}) {
  const heartbeat = acquireHeartbeat();
  let stopped = false;
  const releases = createReleaseSet();
  releases.add('heartbeat', () => heartbeat[Symbol.dispose](), 100);
  // Startup can still acquire resources. Cancel it, and join it before
  // releasing the set.
  const termination = createTermination({
    exit: options.exit,
    pendingReleases: releases.pending,
    scheduleFatalTimeout: options.scheduleFatalTimeout,
    async close() {
      stopped = true;
      releases.cancel();
      // After a failed startup, only what its rollback could not release is left.
      await starting.catch(() => {});
      await releaseOrThrow(releases, 'Server shutdown failed');
    },
  });
  async function start() {
    let unwatch: (() => void) | undefined;
    try {
      unwatch = termination.watchProcess();
      options.acquired?.('process watcher');
      return await startServerRuntime(options, releases, termination);
    } catch (error) {
      releases.cancel();
      try {
        await releaseOrThrow(releases, 'Server startup rollback failed', {
          error,
        });
        throw error;
      } finally {
        unwatch?.();
      }
    }
  }
  const starting = start();
  try {
    return await starting;
  } catch (error) {
    // Interrupted, not failed: the stop reports the outcome and exits.
    if (stopped) await termination.shutdown();
    throw error;
  }
}

async function startServerRuntime(
  options: ServerOptions,
  releases: ReleaseSet,
  termination: ReturnType<typeof createTermination>,
) {
  const log = scopedLog('server');
  // Every owner says how its work is cancelled, or that it must finish. A stop
  // cancels all of them first: a request, or another owner, may be waiting for
  // work whose own release comes later.
  const own = (
    name: string,
    release: () => void | Promise<void>,
    phase: number,
    cancel: (() => void) | 'finishes',
  ) => {
    releases.add(
      name,
      release,
      phase,
      cancel === 'finishes' ? undefined : cancel,
    );
    options.acquired?.(name);
    releases.stopping.throwIfAborted();
  };
  // Start a close that nothing accepted still depends on. Its release waits for
  // the same close, and reports a failure.
  const begin = (close: () => Promise<void>) => () =>
    void close().catch(() => {});
  // Intake ends before producers; all producers settle before persistence/store.
  const env = options.env ?? Deno.env.toObject();
  const cfg = loadConfig((name) => env[name]);
  const startedAt = new Date().toISOString();
  const store = await (options.openStore ?? openStore)(cfg.dataDir, {
    debugLogQueries: cfg.debugLogRequests,
  });
  own('store', () => store.close(), 90, 'finishes');
  const credentials = createSpeakerCredentials({
    store: store.speakers,
    secrets: createSecrets(cfg.secret),
    current(id) {
      return outputs?.get(id, { includeIgnored: true })
        ? {
          revision: outputs.revision(id),
          adopted: outputs.lifetime(id).adopted,
        }
        : null;
    },
  });
  await seedFirstUser(store, cfg);
  const setupMode = await store.users.adminCount() === 0;
  const notify = createNotify();
  const state = createState(store, undefined, notify);
  const persistence = createPersistence(store, undefined, credentials, state);
  own('persistence', () => persistence.close(), 70, 'finishes');
  const publicAddress = createPublicAddress(state);
  if (env.MELOFON_BASE_URL !== undefined) {
    await state.seedIfUnset('server.baseUrl', env.MELOFON_BASE_URL);
  }
  const stopLoggingSettings = await configureLogging(state);
  own('logging settings', stopLoggingSettings, 80, 'finishes');
  const { bind: hatData, retireUserImages } = createHatDataService(
    store,
    cfg,
    state,
  );
  const authentication = createAuthentication(
    store,
    cfg,
    state,
    Date.now,
    notify,
    retireUserImages,
  );
  const media = createMedia(undefined, state);
  own('media', () => media.close(), 40, begin(media.close));
  const lyrics = createLyrics(store, state);
  const outputs: Outputs = createOutputs({
    notify,
    persistence,
    state,
    releaseCredentials: credentials.release,
  });
  await outputs.ready();
  // Tries on private copies whether a file can take what is suggested for it.
  const saveCheck = createSaveCheck({ store, dataDir: cfg.dataDir });
  await saveCheck.start();
  // An interrupted move is finished before the first scan reads the library.
  const scans = createTurn();
  const writes = createTurn();
  const folderTurns = createTurns();
  const names = createNameSuggestions({ store, notify });
  own('name suggestions', () => names.close(), 10, begin(names.close));
  const relocations = createRelocations({
    store,
    media,
    current: names.current,
    writes,
    folders: folderTurns,
    async moved(libraryId, folders) {
      // Others may have waited for this one.
      moves.wake();
      await scan.request({
        mode: 'quick',
        scopes: folders.map((path) => ({ folder: { libraryId, path } })),
      });
    },
  });
  const moves = createMoveQueue({ store, relocations, scans, writes, notify });
  own('file moves', () => moves.close(), 5, begin(moves.close));
  const scan = createScan(store, media, {
    relocations: { scans, settle: relocations.settle },
    saveCheck,
    notify,
    lyrics,
    state,
    last: await store.scan.last(),
  });
  own('scan', () => scan.close(), 10, scan.cancel);
  scan.onScanned(({ whole, changes }) => {
    if (whole || changes.songs.length || changes.albums.length) {
      void names.refresh();
    }
  });
  const proposalCheck = createProposalCheck({ store, saveCheck, notify });
  own(
    'proposal check',
    () => proposalCheck.close(),
    10,
    proposalCheck.cancel,
  );
  const libraries = createLibraries(store, {
    dataDir: cfg.dataDir,
    scan,
    notify,
  });
  const libraryUpload = await createLibraryUpload({
    libraries,
    state,
    media,
    scan,
    turns: folderTurns,
  });
  // Upload publication/cleanup settles while scan and media are still available.
  own('library uploads', () => libraryUpload.close(), 5, libraryUpload.cancel);
  const cleanupFiles = await createCleanupFiles({
    dataDir: cfg.dataDir,
    state,
    media,
  });
  own('cleanup files', () => cleanupFiles.close(), 5, cleanupFiles.cancel);
  const network = createNetwork({ state });
  const radioSource = createRadioSource({ network, state });
  const radioRelay = createRadioRelay({
    store,
    state,
    sessions: authentication.sessions,
    sources: radioSource,
  });
  own('radio relays', () => radioRelay.close(), 10, begin(radioRelay.close));
  const radio = createRadio(store, {
    dataDir: cfg.dataDir,
    state,
    notify,
    network,
    onStationChanged: radioRelay.stationChanged,
  });
  const podcasts = await createPodcasts({
    store,
    state,
    network,
    media,
    dataDir: cfg.dataDir,
    notify,
    stopping: releases.stopping,
  });
  own('podcasts', () => podcasts.close(), 10, begin(podcasts.close));
  const podcastProgress = createPodcastProgress(store, notify);
  own('podcast progress', () => podcastProgress.close(), 60, 'finishes');
  const playbackSources = createPlaybackSource({
    media,
    radio: radioSource,
    artwork: radio,
    state,
    acquireEpisode: podcasts.acquireEpisode,
    songPlaces: store.catalog,
  });
  const lookups = await createLookupRunner({
    store,
    state,
    dataDir: cfg.dataDir,
    notify,
    network,
    scan,
    writes,
  });
  own('lookups', () => lookups.close(), 5, begin(lookups.close));
  const mapping = createPortMapping(env);
  if (env.MELOFON_AIRPLAY_MDNS !== undefined) {
    await state.seedIfUnset(
      'airplay.mdns',
      env.MELOFON_AIRPLAY_MDNS === 'off' ? 'off' : 'on',
    );
  }
  // Load persisted remotes BEFORE discovery starts (plan atv3-session-recycle):
  // this populates the savedOutput cache discovery consults synchronously, and
  // the rows are the restore snapshot below — model identity included.
  const savedOutputs = await persistence.loadOutputs();
  const outputAdmission = createOutputAdmission({
    endpoint(id) {
      const row = outputs.get(id, { includeIgnored: true });
      return row?.host
        ? {
          id,
          protocol: row.type,
          address: row.host,
          ...(row.port === undefined ? {} : { port: row.port }),
        }
        : null;
    },
    changed: () => notify.emit(['outputs'], undefined, 'all'),
  });
  own('output admission', () => outputAdmission.close(), 30, 'finishes');
  const airplay = createAirplayDevices({
    outputs,
    credentials,
    admission: outputAdmission,
    changed: () => notify.emit(['outputs'], undefined, 'all'),
  });
  own('airplay devices', () => airplay.close(), 30, airplay.cancel);
  own('native logging', shutdownNativeLogging, 50, 'finishes');
  const library = createLibrary(store, lyrics, {
    dataDir: cfg.dataDir,
    media,
    state,
    notify,
  });
  const resolveQueueReference = createQueueResolver({
    getSong: (id) => library.getSong(id),
    getStation: (id) => radio.get(id),
    getEpisode: podcasts.queueFacts,
  });
  const nowPlaying = createNowPlaying(store, { state });
  const podcastReports = createPodcastReports({
    progress: podcastProgress,
    sessions: authentication.sessions,
    notify,
    state,
  });
  own('podcast reports', () => podcastReports.close(), 20, 'finishes');
  const speakers = createSpeakers({
    outputs,
    state,
    changePreferences: (change) =>
      persistence.publishedCommands.publish(change).command,
    prepare: airplay.preparePlayback,
    registerAddress: airplay.registerAddress,
    adapterView: airplay.describe,
    retry: (id) =>
      (players.pairingBoot(id) ?? players.bootForSpeaker(id)).retry(id),
    credentials,
    changeCredentials: (id, save) =>
      players.bootForSpeaker(id).changeCredentials(id, save),
    pair: (id) =>
      (players.pairingBoot(id) ?? players.bootForSpeaker(id)).pair(id),
    cancelPairing: async (id) =>
      await players.pairingBoot(id)?.cancelPairing?.(id),
    submitPin: (id, pin) =>
      (players.pairingBoot(id) ?? players.bootForSpeaker(id)).submitPin(
        id,
        pin,
      ),
  });
  const reports: PlaybackReports = createPlaybackReports({
    nowPlaying,
    library,
    sessions: authentication.sessions,
    notify,
    serverRows: () => players.serverRows(),
  });
  own('reports', () => reports.close(), 20, 'finishes');

  // Restart transparency (plan restart-transparency): restore the engine —
  // the persisted queue rehydrated via the library (missing tracks drop with
  // a warn), then the snapshot. Auto-resume PLAY only inside the freshness
  // window with the environment still matching; anything else pauses at the
  // saved place, so a stale save can't surprise the household (3am speaker).
  // Only adopted remotes are restored. Identity/preferences are not live
  // observations and never supply admission facts.
  const memberships = new Map(
    (await store.speakers.loadMemberships()).map((row) => [row.speakerId, row]),
  );
  for (const saved of savedOutputs) {
    const membership = memberships.get(saved.id);
    const row = {
      ...saved,
      playerId: membership?.playerId ?? null,
      linked: membership?.linked ?? true,
    };
    const existing = outputs.get(row.id);
    if (existing !== null) {
      // Keep any already registered facts, applying only saved user state.
      outputs.update(row.id, {
        selected: row.selected,
        volume: row.volume,
        connectionStrategy: row.connectionStrategy,
      }, {
        kind: 'internal',
        via: 'restore',
      });
      // Identity merge (plan atv3-session-recycle): discovery's fresh record
      // keeps its address/TXT; only when it carries no model of its own does
      // the saved identity fill in. A fresh explicit `am` always wins.
      if (existing.model === undefined && row.model !== undefined) {
        const fresh = outputs.get(row.id);
        if (fresh !== null) {
          airplay.register({ ...fresh, model: row.model }, {
            kind: 'internal',
            via: 'restore',
          });
        }
      }
    } else {
      airplay.register({
        id: row.id,
        name: row.name,
        type: row.type,
        selected: row.selected,
        playerId: row.playerId,
        linked: row.linked,
        volume: row.volume,
        connectionStrategy: row.connectionStrategy,
        host: row.host,
        ...(row.port === undefined ? {} : { port: row.port }),
        ...(row.model === undefined ? {} : { model: row.model }),
        ...(row.receiverIdentity === undefined
          ? {}
          : { receiverIdentity: row.receiverIdentity }),
      }, { kind: 'internal', via: 'restore' });
    }
  }
  // Install saved receiver bindings before browsing can introduce aliases.
  const discovery = createAirplayDiscovery({
    outputs,
    state,
    devices: airplay,
    savedOutput: (id) => persistence.savedOutput(id),
  });
  own('discovery', () => discovery.close(), 10, begin(discovery.close));
  const playlists = createPlaylists(store, notify);
  const artwork = createArtwork(library, {
    facts: store.artwork,
    state,
    dataDir: cfg.dataDir,
    playlists,
    podcasts,
    radio,
  });
  own('artwork views', () => artwork.close(), 10, begin(artwork.close));
  const players = await createPlayers({
    store,
    persistence,
    outputs,
    reports,
    notify,
    maxResumeAgeMs: (cfg.resumeMaxAgeSec ?? 300) * 1000,
    onCatalogued: scan.onCatalogued,
    stopping: releases.stopping,
    capacity: airplay.capacity,
    playback: {
      nowPlaying,
      podcastProgress,
      library,
      cfg,
      resolveQueueReference,
      hasEpisodeCopy: podcasts.hasEpisodeCopy,
      expandQueueReference: createQueueExpansion({
        library,
        playlists: createPlaylists(store),
        folders: createFolders(store),
      }),
      prepareQueueMedia: playbackSources.prepare,
      state,
    },
    targets: (id) => ({
      preparePlayback: (signal) => speakers.preparePlayback(signal, id),
      hasPlaybackTarget: () => speakers.hasPlaybackTarget(id),
    }),
    createBoot: (playerId, playback, outputs, capacity) =>
      createAirplayBoot({
        playerId,
        outputs,
        playback,
        media,
        sources: playbackSources,
        notify,
        state,
        devices: airplay,
        capacity,
        artwork,
      }),
  });
  own('players', () => players.close(), 10, players.cancel);
  artwork.followQueues(
    () =>
      players.list().map(({ id }) => ({
        playerId: id,
        currentEntryId: players.get(id).playerView().current?.id ?? null,
        items: players.get(id).queueView().items,
      })),
    notify,
  );
  const playback = players.playback;
  const app = {
    store,
    persistence,
    cfg,
    libraries,
    outputs,
    speakers,
    playback,
    players,
    state,
    airplay,
    outputAdmission,
    identity: createIdentity(store),
    reference: lookups.reference,
    log: scopedLog('core'),
  };
  const core = await pathfinder({ roots: ['core/'], app });
  const artworkBackground = createArtworkBackground({
    artwork,
    store,
    state,
    notify,
    scanning: async () => (await scan.status()).scanning,
    pictured: playlists.pictured,
  });
  own(
    'artwork background',
    () => artworkBackground.close(),
    10,
    begin(artworkBackground.close),
  );
  const settings = createSettings(store, state);
  let hats: Hats | undefined = undefined;
  const bag = {
    log,
    publicAddress,
    webAssets: await createWebAssets(),
    ...(setupMode
      ? {
        setup: {
          ...createSetup({
            users: authentication.users,
            state,
            restartAfter: (completed) => termination.restartAfter(completed),
            log: options.setupLog,
          }),
          acceptsHtml,
        },
      }
      : {}),
    settings,
    plugins: createPlugins(store, lookups, settings),
    decisions: createDecisions(store, {
      dataDir: cfg.dataDir,
      notify,
      check: proposalCheck,
      moves,
      fixDismissed: () => void names.refresh(),
    }),
    preferences: createPreferences(store, state, notify),
    hats: createHatServices(store, () => hats!),
    hatData,
    cfg,
    startedAt,
    server: createServerStatus({
      store,
      version: cfg.version!,
      startedAt,
      hats: () => hats!,
      listens: () => listens.list(),
      scan,
      logger: appLogger(),
    }),
    libraries,
    names: {
      settings: names.settings,
      change: names.change.bind(names),
      preview: names.preview,
      progress: moves.progress,
      stop: moves.stop,
    },
    scan,
    libraryUpload,
    cleanupFiles,
    media,
    ...authentication,
    library,
    folders: createFolders(store),
    reference: Object.freeze({
      get: lookups.reference.get,
      artistByName: lookups.reference.artistByName,
      topTracks: lookups.reference.topTracks,
      similarArtists: lookups.reference.similarArtists,
      radio: lookups.reference.radio,
    }),
    annotation: createAnnotation(store, notify),
    listens: createListens(store),
    playlists,
    radio,
    radioRelay,
    shares: createShares(store, state, library, playlists, notify),
    podcasts,
    clientQueue: createClientQueue(store, notify),
    podcastProgress,
    bookmarks: createBookmarks(store, notify),
    podcastReports,
    nowPlaying,
    playback,
    players,
    stream: createStream(
      media,
      cfg,
      undefined,
      createFileSource(library, podcasts),
      authentication.sessions,
    ),
    zip: createZip(store.catalog),
    ownResponseBody,
    artwork,
    outputs: players.defaultOutputs,
    speakers,
    notify,
    state,
    binds: createBinds(() => hats?.layers() ?? [], mapping),
  };
  const listens = createListenManager({
    core,
    layers: () => hats?.activeLayers() ?? [],
    mapping,
    defaultPort: cfg.listen?.port ?? 8000,
    hostname: cfg.listen?.hostname,
    debugLogRequests: cfg.debugLogRequests,
    debugLogHeaders: cfg.debugLogHeaders,
    setupMode,
    publicAddress,
  });
  own('listeners', () => listens.shutdown(), 0, listens.cancel);
  hats = await createHats({
    store,
    app: bag,
    mapping,
    listens,
    notify,
    setupMode,
  });

  await reports.startReportExpiry(state);

  // MELOFON_AIRPLAY_HOST=<ip>[:port] — unicast-resolve TXT at that host, then
  // register. The CRUD twin is POST /_/outputs. Bare IP if resolve times out.
  const airplayHost = env.MELOFON_AIRPLAY_HOST?.trim();
  if (airplayHost) {
    const match = airplayHost.match(/^(.+?)(?::(\d+))?$/);
    const host = match?.[1] ?? airplayHost;
    const port = match?.[2] === undefined ? undefined : Number(match[2]);
    const row = await airplay.registerAddress({
      name: outputs.list().find((o) => o.host === host)?.name ?? host,
      host,
      ...(port === undefined ? {} : { port }),
    }, { kind: 'internal', via: 'airplay-host-env' });
    log.event('address_registered', {
      host,
      preparation: row ? outputAdmission.describe(row.id).state : 'failed',
    });
  }

  // What changed on disk since the last run. Nobody waits for it: until it has
  // finished, the catalog of the last run answers. Requested before the port
  // opens, so that the first answer already says that a scan is running.
  void scan.scanned.then((counts) => log.event('scan_complete', counts));
  await scan.request({ mode: 'full' });
  moves.wake();
  await listens.ensure([cfg.listen?.port ?? 8000]);
  podcasts.start();
  options.acquired?.('serving');
  return { shutdown: termination.shutdown, setupMode, hats, players };
}
