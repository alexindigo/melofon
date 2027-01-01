// Albums whose files somebody wants moved, one after the other. Each takes its
// turn like a scan does: it starts as soon as a running scan has ended, and a
// scan that somebody asks for meanwhile comes before the next album.
import { type QueueClock, systemClock } from './lookups/queue.ts';
import { type Log, scopedLog } from './logging.ts';
import type { Notify } from './notify.ts';
import { createOperationScope, isStop } from './operations.ts';
import type { Relocations } from './relocate.ts';
import type { Store } from './store/index.ts';
import type { Relocation } from './store/relocations.ts';
import type { Turn } from './turn.ts';

/** What the pages show while albums move. */
export interface MoveProgress {
  /** Albums since there was last nothing to do. */
  total: number;
  /** Those which came to an end, moved or refused. */
  done: number;
  /** Why the next one has not begun. */
  waitingFor: 'scan' | 'interrupted' | null;
}

const RETRY_MS = 60_000;
const LONGEST_RETRY_MS = 60 * 60_000;

export function createMoveQueue(options: {
  store: Pick<Store, 'relocations'>;
  relocations: Pick<Relocations, 'next' | 'announce' | 'addUndo'>;
  scans: Turn;
  writes: Turn;
  notify?: Notify;
  log?: Log;
  clock?: QueueClock;
}) {
  const { store, relocations, scans, writes } = options;
  const clock = options.clock ?? systemClock;
  const log = options.log ?? scopedLog('relocate');
  const operations = createOperationScope('File moves');
  let done = 0;
  let waitingFor: MoveProgress['waitingFor'] = null;
  let running = false;
  let woken = false;
  let retryMs = RETRY_MS;
  let cancelRetry: (() => void) | undefined;

  const announceProposals = (ids: string[]) =>
    options.notify?.emit(['proposals'], { proposals: ids }, 'admins');

  /** The pages look again when the reason is another one. */
  function waitFor(reason: MoveProgress['waitingFor']) {
    if (waitingFor === reason) return;
    waitingFor = reason;
    announceProposals([]);
  }

  async function moveNext(signal: AbortSignal): Promise<Relocation | null> {
    if (scans.taken) waitFor('scan');
    return await scans.run(() => {
      waitFor(null);
      return writes.run(() => relocations.next(signal), signal);
    }, signal);
  }

  /** Returns whether something is left that can only be tried again later. */
  async function drain(signal: AbortSignal): Promise<boolean> {
    const ended: Relocation[] = [];
    try {
      // Each pass leaves one less, or is the last.
      while ((await store.relocations.unfinished()).length) {
        const relocation = await moveNext(signal);
        if (!relocation) break;
        ended.push(relocation);
        done++;
        announceProposals([relocation.id]);
        signal.throwIfAborted();
      }
    } finally {
      waitingFor = null;
      // One scan for all of them. After a stop the next start scans anyway.
      if (ended.length && !signal.aborted) {
        await relocations.announce(ended, signal);
      }
    }
    // What stays open can have a new reason.
    const left = await store.relocations.unfinished();
    if (left.length) announceProposals(left);
    return left.length > 0;
  }

  function wake(): void {
    woken = true;
    if (running || operations.closed) return;
    cancelRetry?.();
    cancelRetry = undefined;
    running = true;
    woken = false;
    void operations.run(({ signal }) =>
      drain(signal).catch((error) => {
        if (!isStop(error, signal)) log.event('relocation_failed', { error });
        return true;
      })
    ).then((left) => {
      running = false;
      if (operations.closed) return;
      if (woken) return wake();
      if (!left) {
        done = 0;
        retryMs = RETRY_MS;
        return;
      }
      waitFor('interrupted');
      // Its disk can be back, or whatever was in the way gone.
      cancelRetry = clock.schedule(wake, retryMs);
      retryMs = Math.min(retryMs * 2, LONGEST_RETRY_MS);
    });
  }

  return {
    /** Something was added, or the server has just started. */
    wake,
    async undo(id: string, otherAccess: boolean): Promise<void> {
      await relocations.addUndo(id, otherAccess);
      wake();
    },
    async progress(): Promise<MoveProgress> {
      const left = (await store.relocations.unfinished()).length;
      return left
        ? { total: done + left, done, waitingFor }
        : { total: 0, done: 0, waitingFor: null };
    },
    /** The current album is finished, the others stay where they are. */
    async stop(): Promise<number> {
      const ids = await store.relocations.cancelWaiting();
      if (ids.length) announceProposals(ids);
      return ids.length;
    },
    /** Ends between two files. The next start goes on from there. */
    close(): Promise<void> {
      cancelRetry?.();
      return operations.close();
    },
  };
}
export type MoveQueue = ReturnType<typeof createMoveQueue>;
