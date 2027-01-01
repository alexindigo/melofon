// Calls to the files of a library may hang as long as its disk does, and each
// holds one of the 32 threads which Deno has for the database and all others.
// So they get lanes: whoever finds no place waits in a queue, not on a thread.
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { sep } from 'node:path';

const PER_LIBRARY = 8;
const FOR_SOUND = 4;
const IN_ALL = 24;
const SMALLEST_PIECE = 64 * 1024;
const LARGEST_PIECE = 2 * 1024 * 1024;

export interface LibraryCall {
  /** Takes the call out of the queue. One which has begun keeps its place. */
  signal?: AbortSignal;
  /** For what somebody listens to: other calls leave it places. */
  sound?: boolean;
}
interface Job {
  root: string;
  sound: boolean;
  start(): void;
}

export function createLibraryLanes() {
  let roots: readonly string[] = [];
  let all = 0;
  const busy = new Map<string, { all: number; others: number }>();
  const queue = new Set<Job>();
  const asked = new Map<string, Promise<unknown>>();
  const rootOf = (path: string) =>
    roots.find((root) =>
      path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
    );
  function fits({ root, sound }: Job): boolean {
    const here = busy.get(root);
    return all < IN_ALL && (here?.all ?? 0) < PER_LIBRARY &&
      (sound || (here?.others ?? 0) < PER_LIBRARY - FOR_SOUND);
  }
  function count({ root, sound }: Job, by: 1 | -1) {
    const here = busy.get(root) ?? { all: 0, others: 0 };
    all += by;
    here.all += by;
    if (!sound) here.others += by;
    busy.set(root, here);
  }
  function place(job: Job, signal?: AbortSignal): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const leave = () => {
      queue.delete(job);
      reject(signal!.reason);
    };
    job.start = () => {
      queue.delete(job);
      signal?.removeEventListener('abort', leave);
      count(job, 1);
      resolve();
    };
    if (fits(job)) job.start();
    else {
      queue.add(job);
      signal?.addEventListener('abort', leave, { once: true });
    }
    return promise;
  }
  async function call<T>(
    path: string,
    run: () => Promise<T>,
    { signal, sound = false }: LibraryCall = {},
  ): Promise<T> {
    signal?.throwIfAborted();
    const root = rootOf(path);
    if (root === undefined) return await run();
    const job: Job = { root, sound, start() {} };
    await place(job, signal);
    try {
      return await run();
    } finally {
      count(job, -1);
      for (const next of queue) if (fits(next)) next.start();
    }
  }
  return {
    /** The folders of the libraries, as they are stored. */
    setRoots(paths: readonly string[]) {
      roots = paths;
    },
    call,
    /** Whoever wants the same while it is asked for gets the same answer. It
     * may be older than the question. */
    joined<T>(path: string, run: () => Promise<T>): Promise<T> {
      const going = asked.get(path) ??
        call(path, run).finally(() => asked.delete(path));
      asked.set(path, going);
      return going as Promise<T>;
    },
  };
}

// The threads belong to the process, and so do the lanes.
const lanes = createLibraryLanes();
export const setLibraryRoots = lanes.setRoots;
/** For any other call which goes to such a file, like a native one. */
export const libraryCall = lanes.call;
export const statLibraryFile = (path: string, options?: LibraryCall) =>
  lanes.call(path, () => Deno.stat(path), options);
export const lstatLibraryFile = (path: string) =>
  lanes.call(path, () => Deno.lstat(path));
export const mayWriteLibrary = (path: string, mode = constants.W_OK) =>
  lanes.call(path, () => access(path, mode));
export const realLibraryPath = (path: string) =>
  lanes.call(path, () => Deno.realPath(path));

const list = (path: string) => Array.fromAsync(Deno.readDir(path));
export type ListLibraryFolder = (
  path: string,
) => Promise<readonly Deno.DirEntry[]>;
/** Only for what people are shown: the answer may be older than the question,
 * since somebody else may have asked before. */
export const listFolderToShow: ListLibraryFolder = (path) =>
  lanes.joined(path, () => list(path));
/** For whoever scans, compares, writes or decides what is stored. */
export const listFolderNow: ListLibraryFolder = (path) =>
  lanes.call(path, () => list(path));

/** Opens a file to read it. Unless Deno has every permission, it resolves the
 * path of an opened file on the main thread, and a disk which hangs then would
 * stop the whole server. So the path is resolved before on another thread; the
 * main thread finds the names in the kernel's cache and doesn't ask the disk,
 * even if it stops in between. A gap remains where the kernel forgets them at
 * once: network or FUSE file systems which are told to cache no names, or for
 * less time than passes between the two. */
export function openLibraryFile(
  path: string,
  options?: LibraryCall,
): Promise<Deno.FsFile> {
  return openingLibraryCall(
    path,
    async () =>
      readInLanes(await Deno.open(path, { read: true }), path, options),
    options,
  );
}
/** For any call which opens this file on its own, to read or to write it. What
 * the call needs from other files of a library is read before it. */
export function openingLibraryCall<T>(
  path: string,
  run: () => Promise<T>,
  options?: LibraryCall,
): Promise<T> {
  return lanes.call(path, async () => {
    // Whatever is wrong with the path, the call itself tells it.
    await Deno.realPath(path).catch(() => {});
    return await run();
  }, options);
}

/** What is done with something open may hang like its opening. */
export function inLibraryLanes<T extends object>(
  open: T,
  path: string,
  names: readonly (keyof T)[],
  options?: LibraryCall,
): T {
  for (const name of names) {
    const own = (open[name] as (...args: unknown[]) => Promise<unknown>)
      .bind(open);
    const laned = (...args: unknown[]) =>
      lanes.call(path, () => own(...args), options);
    Object.assign(open, { [name]: laned });
  }
  return open;
}

function readInLanes(
  file: Deno.FsFile,
  path: string,
  options?: LibraryCall,
): Deno.FsFile {
  inLibraryLanes(file, path, ['read', 'stat'], options);
  let readable: ReadableStream<Uint8Array<ArrayBuffer>> | undefined;
  Object.defineProperty(file, 'readable', {
    get: () => readable ??= libraryFileBody(file),
  });
  return file;
}
/** What follows in the file, which is closed at its end. The first pieces are
 * small, since many who ask leave soon; large ones cost less for each byte. */
export function libraryFileBody(file: Deno.FsFile, length = Infinity) {
  let left = length;
  let piece = SMALLEST_PIECE;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      const bytes = new Uint8Array(Math.min(piece, left));
      const size = left > 0 ? await file.read(bytes) : null;
      piece = Math.min(piece * 8, LARGEST_PIECE);
      if (size === null) {
        file.close();
        controller.close();
        return;
      }
      left -= size;
      controller.enqueue(bytes.subarray(0, size));
    },
    cancel: () => file.close(),
  }, { highWaterMark: 0 });
}

export async function readLibraryFile(
  path: string,
): Promise<Uint8Array<ArrayBuffer>> {
  return await new Response((await openLibraryFile(path)).readable).bytes();
}
