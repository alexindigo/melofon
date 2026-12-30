// A song keeps its ID when its file gets another name. Whoever keeps a path for
// longer than one step opens it here.

export interface SongPlaces {
  /** Follows the names which Melofon gave the file since somebody read `path`.
   * Known at once, so that another file at the old place is never taken for
   * the song. */
  renamed(id: string, path: string): string;
  /** Where the catalog has it now. */
  songPath(id: string): Promise<string | null>;
}

/** Settles like the question, or as soon as nobody needs the answer. */
async function unlessAborted<T>(
  question: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return await question;
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([question, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** The names that files got since the process began. */
export function createRenames() {
  const names = new Map<string, string>();
  const key = (id: string, path: string) => JSON.stringify([id, path]);
  return {
    add(id: string, from: string, to: string): void {
      // The file has this name now, whatever it was called before.
      names.delete(key(id, to));
      names.set(key(id, from), to);
    },
    follow(id: string, path: string): string {
      for (;;) {
        const next = names.get(key(id, path));
        if (next === undefined) return path;
        path = next;
      }
    },
  };
}

/** Opens a song where it was, and only if that fails where the catalog has it
 * now. The catalog can be waiting for a slow disk, and a song that is still in
 * its place must not wait with it. */
export async function openSong<T>(
  places: SongPlaces | undefined,
  song: { id: string; path: string },
  open: (path: string) => Promise<T | null>,
  signal?: AbortSignal,
): Promise<T | null> {
  for (
    let path = places?.renamed(song.id, song.path) ?? song.path;;
  ) {
    let failure: { error: unknown } | undefined;
    try {
      const opened = await open(path);
      if (opened !== null) return opened;
    } catch (error) {
      failure = { error };
    }
    signal?.throwIfAborted();
    const now = await unlessAborted(
      Promise.resolve(places?.songPath(song.id)),
      signal,
    );
    // Not through `renamed`: another program can have given the file its former
    // name back.
    if (!now || now === path) {
      if (failure) throw failure.error;
      return null;
    }
    path = now;
  }
}
