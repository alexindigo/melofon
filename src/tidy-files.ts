// Everything about tidy file names in one place: what is suggested, what moves
// when, and who takes turns with it.
import type { Log } from './logging.ts';
import type { Media } from './media.ts';
import { createMoveQueue } from './move-queue.ts';
import { createNameSuggestions } from './name-suggestions.ts';
import type { Notify } from './notify.ts';
import { createRelocations, type LibrarySave } from './relocate.ts';
import type { ScanService } from './scan.ts';
import type { Store } from './store/index.ts';
import { createTurn } from './turn.ts';

export function createTidyFiles(options: {
  store: Store;
  media: Pick<Media, 'fingerprint'>;
  /** Making and removing folders, shared with uploads. */
  folders: <T>(root: string, work: () => Promise<T>) => Promise<T>;
  notify?: Notify;
  log?: Log;
  /** Points at which a test can stop the process. */
  step?: Parameters<typeof createRelocations>[0]['step'];
}) {
  const { store, notify, log } = options;
  const scans = createTurn();
  const writes = createTurn();
  let scan: Pick<ScanService, 'request' | 'onScanned'> | undefined;
  const names = createNameSuggestions({ store, notify, log });
  const relocations = createRelocations({
    store,
    media: options.media,
    folders: options.folders,
    writes,
    log,
    step: options.step,
    current: names.current,
    finished: (ids) =>
      notify?.emit(['proposals'], { proposals: ids }, 'admins'),
    async moved(libraryId, folders) {
      // Others may have waited for this one.
      moves.wake();
      await scan?.request({
        mode: 'quick',
        scopes: folders.map((path) => ({ folder: { libraryId, path } })),
      });
    },
  });
  const moves = createMoveQueue({
    store,
    relocations,
    scans,
    writes,
    notify,
    log,
  });
  return {
    /** For saves into files of a library. After a stop they go on before the
     * first scan does, which would finish an interrupted move otherwise. */
    async save(save: LibrarySave): Promise<void> {
      const { libraryId } = save;
      const isDone = await writes.run(async () => {
        const where = typeof libraryId === 'string' ? { libraryId } : null;
        if (await store.relocations.isMoving(where)) return false;
        await save.work();
        return true;
      });
      if (!isDone) {
        await scans.run(() => relocations.saveAfterInterrupted(save));
      }
    },
    /** For the scan, which finishes interrupted moves before it reads. */
    relocations: { scans, settle: relocations.settle },
    moves,
    names,
    /** The scan needs the moves, and they need the scan. */
    follow(service: Pick<ScanService, 'request' | 'onScanned'>): () => void {
      scan = service;
      return service.onScanned(({ whole, changes }) => {
        if (whole || changes.songs.length || changes.albums.length) {
          void names.refresh();
        }
      });
    },
    /** What the API offers. */
    service: {
      settings: names.settings,
      change: names.change,
      preview: names.preview,
      progress: moves.progress,
      stop: moves.stop,
    },
  };
}
export type TidyFiles = ReturnType<typeof createTidyFiles>;
