// Every call to the files of a folder, one of which can be held.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';

const CALLS = [
  'open',
  'stat',
  'lstat',
  'realPath',
  'readDir',
  'makeTempFile',
  'writeFile',
  'writeTextFile',
  'copyFile',
  'chmod',
  'chown',
  'mkdir',
  'utime',
  'rename',
  'remove',
  'link',
] as const;
/** Those for which the code under test goes through Node's own object. */
const NODE_CALLS = ['link', 'unlink', 'mkdir', 'rmdir', 'access'] as const;

export interface DiskCall {
  /** The call and its file, generated names without what differs each time. */
  name: string;
  /** The files as they are when its answer comes. */
  files: string;
}

/** Every file below `folder` with its mode and a hash of its bytes. Melofon's
 * own folder holds copies of covers, which are only ever added. */
export function contents(folder: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(folder, { recursive: true }) as string[]) {
    const path = `${folder}/${name}`, stat = statSync(path);
    if (name.startsWith('.melofon/candidates') || !stat.isFile()) continue;
    const hash = createHash('sha1').update(readFileSync(path)).digest('hex');
    files[name] = `${stat.mode.toString(8)} ${hash}`;
  }
  return Object.fromEntries(Object.entries(files).sort());
}

const plain = (name: string) =>
  name.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'ID')
    .replace(/(\.tags-|\.)[0-9a-f]{10,16}(?=\.|$)/g, '$1RANDOM');

/** Counts the calls below `folder`. The disk does the one with the number
 * `held`, but keeps its answer until `answer()`. */
export function diskCalls(folder: string, held?: number) {
  const native = { ...Deno }, node = { ...fs }, calls: DiskCall[] = [];
  /** Node may ask Deno, and that is the same call. */
  let isInNode = false;
  const reached = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const underWay = new Set<Promise<unknown>>();
  async function step(call: string, path: string, run: () => unknown) {
    if (isInNode || !path.startsWith(folder)) return await run();
    const at: DiskCall = {
      name: plain(`${call} ${path.slice(folder.length)}`),
      files: '',
    };
    const isHeld = calls.push(at) - 1 === held;
    let answer: unknown;
    const work = (async () => await run())();
    underWay.add(work);
    try {
      answer = await work;
    } finally {
      underWay.delete(work);
      if (held === undefined) {
        at.files = plain(JSON.stringify(contents(folder)));
      }
      if (isHeld) {
        reached.resolve();
        await answered.promise;
      }
    }
    if (call === 'open') {
      const file = answer as Deno.FsFile;
      const write = file.write.bind(file), sync = file.sync.bind(file);
      Object.assign(file, {
        write: (bytes: Uint8Array) => step('write', path, () => write(bytes)),
        sync: () => step('sync', path, sync),
      });
    }
    return answer;
  }
  const nameOf = (arg: unknown) =>
    typeof arg === 'string' ? arg : (arg as { dir?: string })?.dir ?? '';
  for (const call of CALLS) {
    // deno-lint-ignore no-explicit-any
    const run = native[call] as (...args: any[]) => any;
    Object.assign(Deno, {
      [call]: call === 'readDir'
        ? async function* (path: string) {
          const all = () => Array.fromAsync(run(path));
          yield* await step(call, path, all) as Deno.DirEntry[];
        }
        : (...args: unknown[]) =>
          step(call, nameOf(args[0]), () => run(...args)),
    });
  }
  for (const call of NODE_CALLS) {
    // deno-lint-ignore no-explicit-any
    const run = node[call] as (...args: any[]) => any;
    Object.assign(fs, {
      [call]: (...args: unknown[]) =>
        // A link is known by its new name.
        step(call, nameOf(args[call === 'link' ? 1 : 0]), () => {
          isInNode = true;
          try {
            return run(...args);
          } finally {
            isInNode = false;
          }
        }),
    });
  }
  return {
    calls,
    /** Waits until the disk holds its call. Work which is over without it makes
     * the test fail: the call would never come, and nothing would be proven. */
    reachedBy: (work: Promise<unknown>) =>
      Promise.race([
        reached.promise,
        work.then(() => {
          throw new Error(
            `The work was over after ${calls.length} calls, without call ${
              (held ?? NaN) + 1
            }, which the disk should hold`,
          );
        }),
      ]),
    answer: answered.resolve,
    /** What the disk had begun is done. A kill can't take it back either. */
    done: () => Promise.allSettled([...underWay]),
    restore() {
      for (const call of CALLS) Object.assign(Deno, { [call]: native[call] });
      for (const call of NODE_CALLS) Object.assign(fs, { [call]: node[call] });
    },
  };
}

/** The numbers of the calls worth a round of their own: every state of the
 * files once, and every kind of call once. */
export function differentCalls(calls: DiskCall[]): number[] {
  const names = new Set<string>(), states = new Set<string>();
  return calls.flatMap(({ name, files }, at) => {
    const known = names.has(name) && states.has(files);
    names.add(name);
    states.add(files);
    return known ? [] : [at];
  });
}
