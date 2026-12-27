// src/annotation.ts — app.annotation: per-user star history and ratings. The
// service owns classification policy; persistence and facts belong to store.
import type { Store } from './store/index.ts';
import type {
  AnnotationChange,
  CurrentAnnotation,
  PersonalFacts,
  StarredItem,
  TargetType,
} from './store/annotations.ts';
import type { PersonalTargetIds, Play } from './store/listens.ts';
import type { Notify } from './notify.ts';
export type {
  PersonalFacts,
  StarEvent,
  StarredItem,
  TargetType,
} from './store/annotations.ts';

export interface Annotation {
  current(userId: string, ids: PersonalTargetIds): Promise<{
    annotations: Record<string, CurrentAnnotation>;
    plays: Record<'songs' | 'albums' | 'artists', Record<string, Play>>;
  }>;
  revision(userId: string): Promise<string>;
  changeForUser(
    userId: string,
    type: TargetType,
    targetId: string,
    change: AnnotationChange,
  ): Promise<{ annotation: CurrentAnnotation; play: Play } | null>;
  /** Appends a star (a like), even if already starred. Songs also qualify by
   * retained identity in a configured library; albums/artists must be current. */
  star(username: string, targetId: string): Promise<boolean>;
  /** Appends an unstar. An id that left the catalog keeps the type of the
   * user's latest event for it; false (nothing written) when it has none. */
  unstar(username: string, targetId: string): Promise<boolean>;
  /** Subsonic 1..5; 0 clears the rating row. false (nothing written) when
   * the id is no artist, album or song. */
  setRating(
    username: string,
    targetId: string,
    rating: number,
  ): Promise<boolean>;
  /** Items starred now that still exist (optionally only those in one
   * source), each with its events; ordered by targetId. */
  starred(
    username: string,
    opts?: { folderId?: string },
  ): Promise<StarredItem[]>;
  /** Batch facts: every requested id is present (missing data → not
   * starred, no events, null ratings). Orphans are not filtered. */
  facts(
    username: string,
    targetIds: string[],
    opts?: { bookmarkTrackIds: string[] },
  ): Promise<Record<string, PersonalFacts & { bookmarkPositionMs?: number }>>;
  /** Across all users: star events for the id and distinct users with one. */
  likes(targetId: string): Promise<{ likes: number; users: number }>;
}

export function createAnnotation(store: Store, notify?: Notify): Annotation {
  return {
    async current(userId, ids) {
      const annotations = await store.annotations.current(userId, [
        ...(ids.songs ?? []),
        ...(ids.albums ?? []),
        ...(ids.artists ?? []),
      ]);
      return {
        annotations,
        plays: await store.listens.factsForUser(userId, ids),
      };
    },
    revision: store.annotations.revision,
    async changeForUser(userId, type, targetId, change) {
      const annotation = await store.annotations.changeForUser(
        userId,
        type,
        targetId,
        change,
      );
      if (annotation === null) return null;
      notify?.emit(['personal'], { personal: [targetId] }, { userId });
      const key = `${type}s` as const;
      const plays = await store.listens.factsForUser(userId, {
        [key]: [targetId],
      });
      return { annotation, play: plays[key][targetId] };
    },
    async star(username, targetId) {
      const type = await store.annotations.classify(username, targetId, true);
      if (type === null) return false;
      await store.annotations.appendStarEvent(username, targetId, type, 'star');
      return true;
    },
    async unstar(username, targetId) {
      let type = await store.annotations.classify(username, targetId, true);
      if (type === null) {
        type = await store.annotations.latestTargetType(username, targetId);
        if (type === null) return false;
      }
      await store.annotations.appendStarEvent(
        username,
        targetId,
        type,
        'unstar',
      );
      return true;
    },
    async setRating(username, targetId, rating) {
      if (await store.annotations.classify(username, targetId) === null) {
        return false;
      }
      if (rating === 0) await store.annotations.clearRating(username, targetId);
      else await store.annotations.setRating(username, targetId, rating);
      return true;
    },
    starred: (username, opts) => store.annotations.starred(username, opts),
    async facts(username, targetIds, opts) {
      const facts: Record<
        string,
        PersonalFacts & { bookmarkPositionMs?: number }
      > = await store.annotations.facts(username, targetIds);
      if (!opts?.bookmarkTrackIds.length) return facts;
      const positions = await store.bookmarks.positions(
        username,
        opts.bookmarkTrackIds,
      );
      for (const [id, bookmarkPositionMs] of Object.entries(positions)) {
        if (Object.hasOwn(facts, id)) {
          facts[id].bookmarkPositionMs = bookmarkPositionMs;
        }
      }
      return facts;
    },
    likes: (targetId) => store.annotations.likes(targetId),
  };
}
