// Disposable derived bytes. Filenames are hashes; mtime records LRU across restarts.
// The folder is listed once. From then on this index is the only account of it:
// serialized disk work keeps both equal, so concurrent writers cannot exceed the
// byte budget.
export function createArtworkCache(directory?: string) {
  let clock = 0;
  let tail: Promise<unknown> = Promise.resolve();
  /** Size by name, the least recently used first. */
  let index: Map<string, number> | undefined;
  let total = 0;
  /** The limit the folder was last cleaned up for. */
  let applied = Infinity;
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };
  function forget(name: string) {
    total -= index?.get(name) ?? 0;
    index?.delete(name);
  }
  /** Counts an image as the most recently used, also for the next start. */
  async function use(name: string, size: number) {
    forget(name);
    index!.set(name, size);
    total += size;
    const now = new Date(clock = Math.max(Date.now(), clock + 1));
    try {
      await Deno.utime(`${directory}/${name}`, now, now);
    } catch {
      // Some storage refuses dates. The order counts here until the next start.
    }
  }
  async function list() {
    const entries = [];
    try {
      for await (const entry of Deno.readDir(directory!)) {
        if (
          !entry.isFile || !/^[a-f0-9]{64}\.(png|jpeg|webp)$/.test(entry.name)
        ) continue;
        const stat = await present(Deno.stat(`${directory}/${entry.name}`));
        if (!stat) continue;
        entries.push({
          name: entry.name,
          size: stat.size,
          at: stat.mtime?.getTime() ?? 0,
        });
      }
    } catch (error) {
      // Nothing was ever cached here. Any other failure is tried again.
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    entries.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
    index = new Map(entries.map(({ name, size }) => [name, size]));
    total = entries.reduce((n, entry) => n + entry.size, 0);
    clock = Math.max(clock, entries.at(-1)?.at ?? 0);
  }
  async function prune(limit: number) {
    for (const name of [...index!.keys()]) {
      if (total <= limit) break;
      await present(Deno.remove(`${directory}/${name}`));
      forget(name);
    }
    applied = limit;
  }
  async function open(limit: number) {
    if (!index) await list();
    if (limit !== applied) await prune(limit);
  }
  return {
    get(key: string, limit: number): Promise<Uint8Array | null> {
      return exclusive(async () => {
        if (!directory) return null;
        try {
          await open(limit);
          if (!index!.has(key)) return null;
          const bytes = await Deno.readFile(`${directory}/${key}`);
          await use(key, bytes.length);
          return bytes;
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) forget(key);
          return null;
        } // Deletion/unwritable cache never affects correctness.
      });
    },
    put(key: string, bytes: Uint8Array, limit: number): Promise<void> {
      return exclusive(async () => {
        if (!directory) return;
        const temporary = `${directory}/.write-${crypto.randomUUID()}`;
        try {
          await Deno.mkdir(directory, { recursive: true });
          await open(limit);
          if (bytes.length <= limit) {
            await Deno.writeFile(temporary, bytes, {
              createNew: true,
              mode: 0o600,
            });
            await Deno.rename(temporary, `${directory}/${key}`);
            await use(key, bytes.length);
          }
          await prune(limit);
        } catch {
          /* Cache is optional and disposable. */
        } finally {
          try {
            await Deno.remove(temporary);
          } catch { /* Already published. */ }
        }
      });
    },
  };
}

/** Someone else may have removed the file already. */
async function present<T>(operation: Promise<T>): Promise<T | null> {
  try {
    return await operation;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    return null;
  }
}
