import { openEngine, registerStore } from './engine.ts';
import type { Log } from '../logging.ts';
import { createUsersStore } from './users.ts';
import { createStateStore } from './state.ts';
import { createBookmarksStore } from './bookmarks.ts';
import { createClientQueueStore } from './clientqueue.ts';
import { createNowPlayingStore } from './nowplaying.ts';
import { createListensStore } from './listens.ts';
import { createAnnotationsStore } from './annotations.ts';
import { createPlaylistsStore } from './playlists.ts';
import { createRadioStore } from './radio.ts';
import { createSharesStore } from './shares.ts';
import { createPodcastsStore } from './podcasts.ts';
import { createPodcastProgressStore } from './podcast-progress.ts';
import { createPlaybackStore } from './playback.ts';
import { createPlayersStore } from './players.ts';
import { createSpeakersStore } from './speakers.ts';
import { createCatalogStore } from './catalog.ts';
import { createCandidatesStore, decideNamesIn } from './candidates.ts';
import { createNamingStore } from './naming.ts';
import { createSavesStore } from './saves.ts';
import { createRelocationsStore } from './relocations.ts';
import { createLookupsStore } from './lookups.ts';
import { createReferenceStore } from './reference.ts';
import { createReferenceMatcherStore } from './reference-matcher.ts';
import { createHatsStore } from './hats.ts';
import { createSessionsStore } from './sessions.ts';
import { createPreferencesStore } from './preferences.ts';
import { createScanStore } from './scan.ts';
import { createFoldersStore } from './folders.ts';
import { createArtworkStore } from './artwork.ts';
import { createArtworkLooksStore, inTurn } from './artwork-looks.ts';
import { createHatDataStore } from './hat-data.ts';
import { closeTableRows, tableRowsReady } from './table-rows.ts';

export interface Store {
  hatData: ReturnType<typeof createHatDataStore>;
  artwork: ReturnType<typeof createArtworkStore>;
  artworkLooks: ReturnType<typeof createArtworkLooksStore>;
  folders: ReturnType<typeof createFoldersStore>;
  scan: ReturnType<typeof createScanStore>;
  preferences: ReturnType<typeof createPreferencesStore>;
  sessions: ReturnType<typeof createSessionsStore>;
  hats: ReturnType<typeof createHatsStore>;
  users: ReturnType<typeof createUsersStore>;
  state: ReturnType<typeof createStateStore>;
  bookmarks: ReturnType<typeof createBookmarksStore>;
  clientQueue: ReturnType<typeof createClientQueueStore>;
  nowPlaying: ReturnType<typeof createNowPlayingStore>;
  listens: ReturnType<typeof createListensStore>;
  annotations: ReturnType<typeof createAnnotationsStore>;
  playlists: ReturnType<typeof createPlaylistsStore>;
  radio: ReturnType<typeof createRadioStore>;
  shares: ReturnType<typeof createSharesStore>;
  podcasts: ReturnType<typeof createPodcastsStore>;
  podcastProgress: ReturnType<typeof createPodcastProgressStore>;
  playback: ReturnType<typeof createPlaybackStore>;
  players: ReturnType<typeof createPlayersStore>;
  speakers: ReturnType<typeof createSpeakersStore>;
  catalog: ReturnType<typeof createCatalogStore>;
  candidates: ReturnType<typeof createCandidatesStore>;
  saves: ReturnType<typeof createSavesStore>;
  relocations: ReturnType<typeof createRelocationsStore>;
  naming: ReturnType<typeof createNamingStore>;
  lookups: ReturnType<typeof createLookupsStore>;
  reference: ReturnType<typeof createReferenceStore>;
  referenceMatcher: ReturnType<typeof createReferenceMatcherStore>;
  openViews(): Promise<void>;
  ping(): Promise<void>;
  health(): { ok: boolean; waitingMs?: number };
  close(): Promise<void>;
}

export async function openStore(
  dataDir: string,
  opts: { debugLogQueries?: boolean; log?: Log } = {},
): Promise<Store> {
  const engine = await openEngine(dataDir, opts);
  const speakers = createSpeakersStore(engine);
  const lookups = createLookupsStore(engine);
  const artworkLooks = createArtworkLooksStore(engine);
  const clientQueue = createClientQueueStore(engine);
  // A change of the catalog is a reason for lookups and for artwork.
  const catalog = createCatalogStore(engine, clientQueue, {
    ...lookups,
    lookAtIn: inTurn(lookups.lookAtIn, artworkLooks.lookAtIn),
    lookAtAllIn: inTurn(lookups.lookAtAllIn, artworkLooks.retryIn),
    lookAtScannedIn: inTurn(lookups.lookAtScannedIn, artworkLooks.retryIn),
  });
  const store: Store = {
    hatData: createHatDataStore(engine),
    artwork: createArtworkStore(engine),
    artworkLooks,
    folders: createFoldersStore(engine),
    scan: createScanStore(engine),
    preferences: createPreferencesStore(engine),
    sessions: createSessionsStore(engine),
    hats: createHatsStore(engine),
    users: createUsersStore(engine),
    state: createStateStore(engine),
    bookmarks: createBookmarksStore(engine),
    clientQueue,
    nowPlaying: createNowPlayingStore(engine),
    listens: createListensStore(engine),
    annotations: createAnnotationsStore(engine),
    playlists: createPlaylistsStore(engine),
    radio: createRadioStore(engine),
    shares: createSharesStore(engine),
    podcasts: createPodcastsStore(engine),
    podcastProgress: createPodcastProgressStore(engine),
    playback: createPlaybackStore(engine, speakers),
    players: createPlayersStore(engine),
    speakers,
    catalog: {
      ...catalog,
      async rememberPictures(files, relied) {
        await artworkLooks.lookAtUnseenPictures(files);
        await catalog.rememberPictures(files, relied);
      },
    },
    candidates: createCandidatesStore(engine, lookups),
    saves: createSavesStore(engine),
    relocations: createRelocationsStore(engine, {
      moveFileIn: catalog.moveFileIn,
      lookAtMovedIn: catalog.lookAtMovedIn,
      releaseSavesIn: lookups.releaseSavesIn,
      decideNamesIn,
    }),
    naming: createNamingStore(engine),
    lookups,
    reference: createReferenceStore(engine),
    referenceMatcher: createReferenceMatcherStore(engine),
    openViews: engine.openViews,
    ping: engine.ping,
    health: engine.health,
    close() {
      const closing = engine.close();
      void closing.then(function closeCommittedRows() {
        closeTableRows(engine);
      }, () => {});
      return closing;
    },
  };
  registerStore(store, engine);
  try {
    await tableRowsReady(engine);
    await store.lookups.resetActive();
  } catch (error) {
    await engine.close();
    throw error;
  }
  return store;
}
