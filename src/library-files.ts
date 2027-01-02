// Calls to the files of a library may hang as long as its disk does, and each
// holds one of the 32 threads which Deno has for the database and all others.
// So they get lanes: whoever finds no place waits in a queue, not on a thread.
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { LibraryError } from './library-errors.ts';
import type { LibraryRow } from './store/catalog.ts';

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

/** The library was removed or has another folder. */
export class LibraryGoneError extends LibraryError {
  constructor() {
    super('not_found', 'This library was removed or has another folder');
  }
}
/** How every library call ends at a stop. It says nothing about the file. */
export class LibraryStopped extends DOMException {
  constructor() {
    super('The server stops', 'AbortError');
  }
}
/** For a `catch` which takes a failure for an answer. The end of a library's
 * life is none: it says nothing about the file. */
export function unlessEnded(error: unknown): null {
  if (error instanceof LibraryGoneError || error instanceof LibraryStopped) {
    throw error;
  }
  return null;
}

/** A library with one folder, from when it is stored until it is removed or gets
 * another folder. The same folder later is a new life. */
export interface LibraryLife {
  readonly id: string;
  /** Another one for each life, also of the same library. */
  readonly key: string;
  readonly root: string;
  /** `closed`: nobody has asked its disk yet. `gone`: also at a stop. */
  phase: 'closed' | 'open' | 'gone';
  /** Ends with it. The reason tells how. */
  readonly signal: AbortSignal;
}
interface Life extends LibraryLife {
  end(reason: unknown): void;
  /** Calls and lent work which go on. A gone life can get new ones: an upload or
   * a save keeps to the folder in which it began. */
  held: Set<Promise<unknown>>;
  /** What earlier lives with these files still did when this one began. Whoever
   * comes later to these files belongs to this life. */
  earlier: Promise<unknown>;
}

const contains = (root: string, path: string) =>
  path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
/** By real paths: no link leads to another place. */
export const isInside = (root: string, real: string, path: string) =>
  real === resolve(path) && contains(root, real);

/** Nobody waits for it any more, so nobody else closes what has been opened. */
async function closeUnowned(open: unknown) {
  const { close } = Object(open) as { close?(): unknown };
  await close?.call(open);
}
/** The work, or the end of the signal if that comes first. Nobody waits any more
 * then for what has begun: it may hang as long as the disk. */
async function untilEnd<T>(
  work: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const leave = () => reject(signal.reason);
  signal.addEventListener('abort', leave, { once: true });
  work().then((value) => {
    if (signal.aborted) void closeUnowned(value).catch(() => {});
    else resolve(value);
  }, reject).finally(() => signal.removeEventListener('abort', leave));
  return await promise;
}

/** The files of one life of a library, for code that changes them. Whatever is
 * called here ends with that life. Paths are absolute. */
function libraryFiles(
  life: LibraryLife,
  during: <T>(run: () => Promise<T>) => Promise<T>,
  lane: <T>(path: string, run: () => Promise<T>) => Promise<T>,
) {
  const { root, signal } = life;
  const call = async <T>(path: string, run: () => Promise<T>): Promise<T> => {
    if (!contains(root, path)) throw new Error('Path is not in its library');
    return await during(() => lane(path, run));
  };
  const facts = (path: string) => call(path, () => Deno.lstat(path));
  const real = (path: string) => call(path, () => Deno.realPath(path));
  return {
    life,
    root,
    signal,
    /** For native work, which has threads of its own. */
    during,
    call,
    facts,
    /** What is at this place, without following a link. */
    look: (path: string): Promise<Deno.FileInfo | null> =>
      facts(path).catch((error) => {
        if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return null;
        throw error;
      }),
    list: (path: string) => call(path, () => list(path)),
    isEmpty: (path: string) =>
      call(path, async () => {
        for await (const _ of Deno.readDir(path)) return false;
        return true;
      }),
    inside: async (path: string) =>
      isInside(await real(root), await real(path), path),
    access: (path: string, mode: number) =>
      call(path, () => fs.access(path, mode)),
    /** Keeps a folder's entries through a power failure. */
    sync: (path: string) =>
      call(path, async () => {
        // See `openLibraryFile`.
        await Deno.realPath(path).catch(() => {});
        using folder = await Deno.open(path, { read: true });
        await folder.sync();
      }),
    rename: (from: string, to: string) =>
      call(from, () => Deno.rename(from, to)),
    link: (from: string, to: string) => call(to, () => fs.link(from, to)),
    unlink: (path: string) => call(path, () => fs.unlink(path)),
    mkdir: (path: string, recursive = false) =>
      call(path, () => fs.mkdir(path, { recursive })),
    rmdir: (path: string) => call(path, () => fs.rmdir(path)),
    chmod: (path: string, mode: number) =>
      call(path, () => Deno.chmod(path, mode)),
    chown: (path: string, uid: number | null, gid: number | null) =>
      call(path, () => Deno.chown(path, uid, gid)),
  };
}
export type LibraryFiles = ReturnType<typeof libraryFiles>;
export interface LibraryFile {
  files: LibraryFiles;
  path: string;
}
type StoredLibrary = Pick<LibraryRow, 'id' | 'path'>;

export function createLibraryLanes() {
  let lives: readonly Life[] = [];
  let all = 0;
  const busy = new Map<string, { all: number; others: number }>();
  const queue = new Set<Job>();
  const asked = new Map<string, Promise<unknown>>();
  /** Another one after each stop, so a call ends with the one of its time. */
  let stopping = new AbortController();
  const living = (id: string) =>
    lives.find((life) => life.id === id && life.phase !== 'gone');
  /** Songs have their former paths until a scan, so a former folder counts. */
  const lifeAt = (path: string) => {
    const here = lives.filter(({ root }) => contains(root, path));
    return here.find(({ phase }) => phase !== 'gone') ?? here[0];
  };
  function beginLife(id: string, root: string): Life {
    const abort = new AbortController();
    return {
      id,
      key: crypto.randomUUID(),
      root,
      phase: 'open',
      signal: abort.signal,
      end: (reason) => abort.abort(reason),
      held: new Set(),
      earlier: Promise.allSettled(
        lives.filter((life) =>
          life.phase === 'gone' &&
          (contains(life.root, root) || contains(root, life.root))
        ).flatMap(({ held }) => [...held]),
      ),
    };
  }
  function endLife(life: Life, reason: unknown) {
    life.phase = 'gone';
    life.end(reason);
  }
  async function hold<T>(life: Life, work: () => Promise<T>): Promise<T> {
    const held = work();
    life.held.add(held);
    try {
      return await held;
    } finally {
      life.held.delete(held);
    }
  }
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
  function place(
    job: Job,
    end: AbortSignal,
    signal?: AbortSignal,
  ): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let leaving = end;
    const leave = () => {
      queue.delete(job);
      reject(leaving.reason);
    };
    job.start = () => {
      queue.delete(job);
      leaving.removeEventListener('abort', leave);
      count(job, 1);
      resolve();
    };
    if (fits(job)) job.start();
    else {
      queue.add(job);
      if (signal) leaving = AbortSignal.any([end, signal]);
      leaving.addEventListener('abort', leave, { once: true });
    }
    return promise;
  }
  async function call<T>(
    path: string,
    run: () => Promise<T>,
    { signal, sound = false }: LibraryCall = {},
  ): Promise<T> {
    signal?.throwIfAborted();
    const life = lifeAt(path), end = stopping.signal;
    if (!life) return await run();
    const work = async () => {
      const job: Job = { root: life.root, sound, start() {} };
      await place(job, end, signal);
      try {
        return await run();
      } finally {
        count(job, -1);
        for (const next of queue) if (fits(next)) next.start();
      }
    };
    return await untilEnd(() => hold(life, work), end);
  }
  /** Closes what is open. A stop begins it, too, but doesn't wait for it. */
  async function close(
    path: string,
    run: () => Promise<void>,
    options?: LibraryCall,
  ): Promise<void> {
    let begun = false;
    const begin = () => {
      begun = true;
      return run();
    };
    try {
      await call(path, begin, options);
    } catch (error) {
      if (!stopping.signal.aborted) throw error;
      if (!begun) void run().catch(() => {});
    }
  }
  return {
    /** The libraries as they are stored. The life of `left` ends also if it has
     * its former folder back by now. */
    setLibraries(rows: readonly StoredLibrary[], left?: string) {
      for (const life of lives) {
        if (
          life.phase === 'gone' || life.id !== left &&
            rows.some(({ id, path }) => id === life.id && path === life.root)
        ) continue;
        endLife(life, new LibraryGoneError());
      }
      for (const { id, path } of rows) {
        if (living(id)) continue;
        const others = lives.filter(({ root, held }) =>
          root !== path || held.size
        );
        lives = [beginLife(id, path), ...others];
      }
    },
    /** Of a library as somebody has read it. It can have left since. */
    lifeOf({ id, path }: StoredLibrary): LibraryLife {
      stopping.signal.throwIfAborted();
      const life = living(id);
      if (life?.root !== path) throw new LibraryGoneError();
      return life;
    },
    /** Lends the files of a library to whoever gives them other names. The life
     * is not over before this work has ended, its steps in the store included:
     * the next one with this folder waits for it. So it must not wait for a call
     * by path, nor for a turn without the `signal`, nor for anybody who may do
     * that. */
    withFiles<T>(
      life: LibraryLife,
      work: (files: LibraryFiles) => Promise<T>,
    ): Promise<T> {
      const own = life as Life;
      return hold(own, async () => {
        await untilEnd(() => own.earlier, own.signal);
        return await work(libraryFiles(
          own,
          (run) => untilEnd(() => hold(own, run), own.signal),
          (path, run) => call(path, run, { signal: own.signal }),
        ));
      });
    },
    call,
    close,
    untilStop: <T>(work: () => Promise<T>) => untilEnd(work, stopping.signal),
    stopSignal: () => stopping.signal,
    /** The server stops: no call begins any more, neither to go on nor to undo
     * or tidy up. The files are left as a kill would leave them, and the next
     * start finds what was begun. */
    stop() {
      const reason = new LibraryStopped();
      stopping.abort(reason);
      for (const life of lives) {
        if (life.phase !== 'gone') endLife(life, reason);
      }
    },
    /** The stop has ended, and everybody who could go on with it. */
    start() {
      stopping = new AbortController();
    },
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
export const { setLibraries, lifeOf, withFiles } = lanes;
/** For any other call which goes to such a file, like a native one. */
export const libraryCall = lanes.call;
export const startLibraryCalls = lanes.start;
export const stopLibraryCalls = lanes.stop;
export const closeLibraryInput = lanes.close;
export const throwIfLibraryStopped = () => lanes.stopSignal().throwIfAborted();
/** From now on a file which could not be read may well be there. */
export const isLibraryStopped = () => lanes.stopSignal().aborted;
export const statLibraryFile = (path: string, options?: LibraryCall) =>
  lanes.call(path, () => Deno.stat(path), options);
export const lstatLibraryFile = (path: string) =>
  lanes.call(path, () => Deno.lstat(path));
export const mayWriteLibrary = (path: string, mode = constants.W_OK) =>
  lanes.call(path, () => fs.access(path, mode));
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
  const end = lanes.stopSignal();
  return lanes.call(path, async () => {
    // Whatever is wrong with the path, the call itself tells it.
    await Deno.realPath(path).catch(() => {});
    end.throwIfAborted();
    return await run();
  }, options);
}

/** Opens a file with other options than to read it. Never by Node's `open`: its
 * writes run on the main thread, and its `close` waits for a call which hangs. */
export const openLibraryFileWith = (path: string, options: Deno.OpenOptions) =>
  openingLibraryCall(
    path,
    async () => readInLanes(await Deno.open(path, options), path),
  );
/** A new file which nobody else may read yet. */
export const createLibraryFile = (path: string) =>
  openLibraryFileWith(path, { createNew: true, write: true, mode: 0o600 });
export const renameLibraryFile = (from: string, to: string) =>
  lanes.call(to, () => Deno.rename(from, to));
export const removeLibraryFile = (path: string) =>
  lanes.call(path, () => Deno.remove(path));
export const chmodLibraryFile = (path: string, mode: number) =>
  lanes.call(path, () => Deno.chmod(path, mode));

function replace<T extends object>(
  open: T,
  names: readonly (keyof T)[],
  by: (run: () => Promise<unknown>) => Promise<unknown>,
): T {
  for (const name of names) {
    const own = (open[name] as (...args: unknown[]) => Promise<unknown>)
      .bind(open);
    Object.assign(open, {
      [name]: (...args: unknown[]) => by(() => own(...args)),
    });
  }
  return open;
}
/** What is done with something open may hang like its opening. */
export const inLibraryLanes = <T extends object>(
  open: T,
  path: string,
  names: readonly (keyof T)[],
  options?: LibraryCall,
  call = lanes.call,
) => replace(open, names, (run) => call(path, run, options));
/** For native work, which reads a file on threads of its own. */
export const endAtLibraryStop = <T extends object>(
  open: T,
  names: readonly (keyof T)[],
) => replace(open, names, lanes.untilStop);

function readInLanes(
  file: Deno.FsFile,
  path: string,
  options?: LibraryCall,
): Deno.FsFile {
  inLibraryLanes(file, path, ['read', 'stat', 'write', 'sync'], options);
  let readable: ReadableStream<Uint8Array<ArrayBuffer>> | undefined;
  Object.defineProperty(file, 'readable', {
    get: () => readable ??= libraryFileBody(file),
  });
  return file;
}
/** What follows in the file. The body owns it from here on: it is closed at its
 * end, when a read fails, and when nobody reads on. The first pieces are small,
 * since many who ask leave soon; large ones cost less for each byte. */
export function libraryFileBody(file: Deno.FsFile, length = Infinity) {
  let left = length;
  let piece = SMALLEST_PIECE;
  let isOpen = true;
  const close = () => {
    if (isOpen) file.close();
    isOpen = false;
  };
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      const bytes = new Uint8Array(Math.min(piece, left));
      const size = left > 0
        ? await file.read(bytes).catch((error) => {
          close();
          throw error;
        })
        : null;
      piece = Math.min(piece * 8, LARGEST_PIECE);
      if (size === null) {
        close();
        controller.close();
        return;
      }
      left -= size;
      controller.enqueue(bytes.subarray(0, size));
    },
    cancel: close,
  }, { highWaterMark: 0 });
}

export async function readLibraryFile(
  path: string,
): Promise<Uint8Array<ArrayBuffer>> {
  return await new Response((await openLibraryFile(path)).readable).bytes();
}
