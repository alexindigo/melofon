// What saving an open cover or lyrics proposal would do, found out when an
// admin looks at it. Listeners may see such a proposal already, so it stays
// where it is; only the promise to put it into the files is checked.
import { Buffer } from 'node:buffer';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { everyEmbeddedPicture, imageHash } from './images.ts';
import { scopedLog } from './logging.ts';
import { lyricsTagValue } from './lyrics.ts';
import type { Notify } from './notify.ts';
import type { SaveCheck } from './save-check.ts';
import type { Candidate } from './store/candidates.ts';
import type { Store } from './store/index.ts';
import type { ProposalFiles } from './store/saves.ts';
import { tagRefusalReason } from './tag-refusal.ts';
import { materializeLyrics } from './unify.ts';
import { parseLibraryFile } from './lyrics-metadata.ts';

/** Songs of the album whose files can't take the cover. */
export type CoverForecast = Pick<ProposalFiles, 'songCount' | 'refused'>;
export type ProposalCheck = ReturnType<typeof createProposalCheck>;

/** Whether a file can take a picture does not depend on which one it is. */
const anyPicture = {
  bytes: new Uint8Array(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )),
  mime: 'image/png',
};
const KEPT_FORECASTS = 100;

async function hasOnlyPicture(path: string, hash: string): Promise<boolean> {
  const pictures = everyEmbeddedPicture(await parseLibraryFile(path));
  return pictures.length === 1 && await imageHash(pictures[0].data) === hash;
}

export function createProposalCheck(options: {
  store: Store;
  saveCheck: Pick<SaveCheck, 'ask'>;
  notify?: Notify;
}) {
  const { store, saveCheck } = options;
  const log = scopedLog('decisions');
  const forecasts = new Map<string, CoverForecast>();
  const running = new Map<string, Promise<void>>();
  const stopping = new AbortController();
  const { signal } = stopping;

  async function forecastCover(
    { entityId, imageHash }: Candidate,
  ): Promise<CoverForecast | null> {
    const album = await store.catalog.forWriting.getAlbum(entityId);
    const songs = album?.songs ?? [];
    const refused: CoverForecast['refused'] = [];
    for (const song of songs) {
      try {
        const { reason } = await saveCheck.ask(
          song,
          { picture: anyPicture },
          'cover',
          signal,
        );
        if (!reason || await hasOnlyPicture(song.path, imageHash)) continue;
        refused.push({
          songId: song.id,
          title: song.title ?? basename(song.path),
          code: reason,
          message: tagRefusalReason(reason),
        });
      } catch {
        signal.throwIfAborted(); // A missing song: the save finds out.
      }
    }
    return refused.length ? { songCount: songs.length, refused } : null;
  }

  /** True when there is something new to show. */
  async function checkCover(candidate: Candidate): Promise<boolean> {
    const forecast = await forecastCover(candidate);
    const before = forecasts.get(candidate.id) ?? null;
    forecasts.delete(candidate.id);
    if (forecast) forecasts.set(candidate.id, forecast);
    for (const id of forecasts.keys()) {
      if (forecasts.size <= KEPT_FORECASTS) break;
      forecasts.delete(id);
    }
    return !isDeepStrictEqual(forecast, before);
  }

  async function checkLyrics(candidate: Candidate): Promise<boolean> {
    const { song, entries } = await materializeLyrics(store, candidate);
    const { news } = await saveCheck.ask(
      song,
      { lyrics: entries.map(lyricsTagValue) },
      'lyrics',
      signal,
    );
    return news;
  }

  async function check(candidate: Candidate): Promise<void> {
    try {
      const news = candidate.kind === 'cover'
        ? await checkCover(candidate)
        : await checkLyrics(candidate);
      signal.throwIfAborted();
      if (!news) return;
      options.notify?.emit(
        ['proposals'],
        { proposals: [candidate.id] },
        'admins',
      );
    } catch (error) {
      // Nobody knows then, and the save decides.
      if (!signal.aborted) {
        log.event('proposal_check_failed', { proposalId: candidate.id, error });
      }
    }
  }

  return {
    /** What is known by now. The rest is looked up behind the answer, and
     * announced when it is news. */
    look(candidate: Candidate): CoverForecast | null {
      const { id, state, kind, entityType } = candidate;
      const checkable = state === 'open' &&
        (kind === 'cover' && entityType === 'album' || kind === 'lyrics');
      if (!checkable) {
        forecasts.delete(id);
        return null;
      }
      if (!signal.aborted && !running.has(id)) {
        running.set(id, check(candidate).finally(() => running.delete(id)));
      }
      return forecasts.get(id) ?? null;
    },
    cancel() {
      stopping.abort(new Error('Server stops'));
    },
    async close() {
      this.cancel();
      await Promise.all(running.values());
    },
  };
}
