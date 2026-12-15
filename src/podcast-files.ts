// Only this core owner constructs, reads or removes podcast filesystem paths.
// Persisted paths and feed text are never authority to touch arbitrary files.
import { basename, dirname, join, resolve } from 'node:path';
import { readImage } from './images.ts';
import type { ReadArtworkSource } from './artwork-sources.ts';

const id = (value: string, prefix: string) => {
  if (!new RegExp(`^${prefix}-[a-f0-9-]{36}$`).test(value)) {
    throw new Error('Invalid podcast id');
  }
  return value;
};
const missing = (error: unknown) => error instanceof Deno.errors.NotFound;
export function createPodcastFiles(dataDir: string) {
  const root = resolve(dataDir, 'podcasts');
  const readers = new Map<string, number>();
  const retired = new Set<string>();
  const retiredChannels = new Map<string, string>();
  const removals = new Map<string, Promise<void>>();
  async function directory(channelId: string, create = false) {
    const path = join(root, id(channelId, 'podcast'));
    if (create) await Deno.mkdir(dataDir, { recursive: true });
    for (const part of [root, path]) {
      try {
        if (create) await Deno.mkdir(part);
      } catch (error) {
        if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
      }
      const stat = await Deno.lstat(part);
      if (!stat.isDirectory || stat.isSymlink) {
        throw new Error('Unsafe podcast directory');
      }
    }
    return path;
  }
  async function remove(path: string) {
    try {
      await Deno.remove(path);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  function ownedName(episodeId: string, name: string) {
    id(episodeId, 'episode');
    return name.startsWith(`${episodeId}.`) && /^[a-z0-9.-]+$/.test(name) &&
      !name.includes('..');
  }
  function ownedEpisodePath(
    channelId: string,
    episodeId: string,
    path: string | null,
  ) {
    if (!path || !ownedName(episodeId, basename(path))) return null;
    const dir = join(root, id(channelId, 'podcast'));
    return path === join(dir, basename(path)) ? path : null;
  }
  async function existingEpisodePath(channelId: string, path: string) {
    try {
      await directory(channelId);
      const stat = await Deno.lstat(path);
      return stat.isFile && !stat.isSymlink ? path : null;
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }
  function removeOwned(path: string, work: () => Promise<void>) {
    const pending = removals.get(path);
    if (pending) return pending;
    const result = work().finally(() => removals.delete(path));
    removals.set(path, result);
    return result;
  }
  async function collect(path: string) {
    const dir = dirname(path);
    if (retired.has(path) && !readers.has(path)) {
      await removeOwned(path, async function removeGeneration() {
        // A lease may outlive the directory validation done at acquisition.
        try {
          await directory(basename(dir));
          await remove(path);
        } catch (error) {
          if (!missing(error)) throw error;
        }
        // A failed request cleanup leaves this generation owned by the
        // filesystem service until a release or reconciliation removes it.
        retired.delete(path);
      });
    }
    const channel = retiredChannels.get(dir);
    if (channel && ![...readers.keys()].some((file) => dirname(file) === dir)) {
      await removeOwned(dir, async function removeChannel() {
        try {
          await Deno.remove(await directory(channel), { recursive: true });
        } catch (error) {
          if (!missing(error)) throw error;
        }
        retiredChannels.delete(dir);
        for (const file of retired) {
          if (dirname(file) === dir) retired.delete(file);
        }
      });
    }
  }
  function retire(path: string) {
    retired.add(path);
    return collect(path);
  }
  return {
    async acquire(channelId: string, episodeId: string, path: string | null) {
      const owned = ownedEpisodePath(channelId, episodeId, path);
      if (
        !owned || retired.has(owned) || retiredChannels.has(dirname(owned))
      ) {
        return null;
      }
      const leasedPath = owned;
      // Reserve before lstat. Retirement must remain visible until this
      // validation finishes, even if lstat captured a now-stale result.
      readers.set(leasedPath, (readers.get(leasedPath) ?? 0) + 1);
      let released = false;
      function release() {
        // Release bookkeeping cannot suspend behind a concurrent retirement.
        if (!released) {
          released = true;
          const count = readers.get(leasedPath)! - 1;
          if (count) readers.set(leasedPath, count);
          else readers.delete(leasedPath);
        }
        // Failed removals stay retired; another release/reconcile retries them.
        return collect(leasedPath);
      }
      let admitted = false;
      try {
        admitted = await existingEpisodePath(channelId, leasedPath) !== null &&
          !retired.has(leasedPath) && !retiredChannels.has(dirname(leasedPath));
        return admitted ? { path: leasedPath, release } : null;
      } finally {
        if (!admitted) await release();
      }
    },
    async publicationPath(
      channelId: string,
      episodeId: string,
      extension: string,
    ) {
      const path = await this.path(channelId, episodeId, extension);
      return path.slice(0, -extension.length) + crypto.randomUUID() + '.' +
        extension;
    },
    async path(channelId: string, episodeId: string, extension: string) {
      id(episodeId, 'episode');
      if (!/^[a-z0-9]+$/.test(extension)) {
        throw new Error('Invalid podcast extension');
      }
      return join(
        await directory(channelId, true),
        `${episodeId}.${extension}`,
      );
    },
    async cleanup(channelId: string, episodeId: string) {
      let dir: string;
      try {
        dir = await directory(channelId);
      } catch (error) {
        if (missing(error)) return;
        throw error;
      }
      for await (const entry of Deno.readDir(dir)) {
        if (
          !entry.isDirectory && ownedName(episodeId, entry.name) &&
          (entry.name.endsWith('.part') || entry.name.endsWith('.download'))
        ) {
          await remove(join(dir, entry.name));
        }
      }
    },
    async episodePath(
      channelId: string,
      episodeId: string,
      path: string | null,
    ) {
      const owned = ownedEpisodePath(channelId, episodeId, path);
      return owned && await existingEpisodePath(channelId, owned);
    },
    async reconcile(
      channelId: string,
      episodeId: string,
      committedPath: string | null,
    ) {
      const keep = await this.episodePath(channelId, episodeId, committedPath);
      if (keep) retired.delete(keep);
      let dir: string;
      try {
        dir = await directory(channelId);
      } catch (error) {
        if (missing(error)) return;
        throw error;
      }
      for await (const entry of Deno.readDir(dir)) {
        const path = join(dir, entry.name);
        if (
          !entry.isDirectory && ownedName(episodeId, entry.name) &&
          path !== keep
        ) await retire(path);
      }
    },
    async deleteEpisode(
      channelId: string,
      episodeId: string,
      path: string | null,
    ) {
      // A malicious/stale persisted reference cannot delete outside this owner.
      if (path && ownedName(episodeId, basename(path))) {
        try {
          const dir = await directory(channelId);
          if (path === join(dir, basename(path))) await retire(path);
        } catch (error) {
          if (!missing(error)) throw error;
        }
      }
      await this.reconcile(channelId, episodeId, null);
    },
    async deleteChannel(channelId: string) {
      try {
        const dir = await directory(channelId);
        retiredChannels.set(dir, channelId);
        await collect(join(dir, 'cover.jpg'));
      } catch (error) {
        if (!missing(error)) throw error;
      }
    },
    async saveImage(channelId: string, bytes: Uint8Array, extension: string) {
      if (!['png', 'jpg', 'gif', 'webp'].includes(extension)) {
        throw new Error('Invalid podcast image');
      }
      const dir = await directory(channelId, true);
      const path = join(dir, `cover.${extension}`);
      const temporary = join(dir, `cover.${crypto.randomUUID()}.part`);
      try {
        await Deno.writeFile(temporary, bytes, { createNew: true });
        await Deno.rename(temporary, path);
      } finally {
        await remove(temporary);
      }
      return path;
    },
    async image(
      channelId: string,
      path: string | null,
      maxBytes: number,
      read?: ReadArtworkSource,
    ) {
      if (!path || !/^cover\.(png|jpg|gif|webp)$/.test(basename(path))) {
        return null;
      }
      try {
        if (path !== join(await directory(channelId), basename(path))) {
          return null;
        }
        if ((await Deno.lstat(path)).isSymlink) return null;
        const load = async () => {
          const bytes = await readImage(path, maxBytes);
          return bytes
            ? {
              bytes,
              format: `image/${
                path.endsWith('.jpg') ? 'jpeg' : path.split('.').pop()
              }`,
            }
            : null;
        };
        return read ? await read(path, 'image-v1', load) : await load();
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
  };
}
