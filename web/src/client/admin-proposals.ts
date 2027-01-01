import type {
  Proposal as WireProposal,
  ProposalFiles,
  PublicationStatus,
  TagField,
} from '../protocol/admin.ts';
import { hasFeature, hasRight } from '../protocol/capabilities.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type { ApiRight, JsonValue, Me, Song } from '../protocol/types.ts';
import { resolveMediaUrl } from '../protocol/urls.ts';
import type { ApiOptions } from './api.ts';
import { createProposalReview } from './proposal-review.ts';
import {
  dayRange,
  type ProposalFilter,
  type ProposalQuery,
} from './proposal-query.ts';
import {
  createSettingsRead,
  requireAdmin,
  type SettingsPorts,
} from './settings-resource.ts';

/** A received proposal with its image link checked and resolved. */
export interface Proposal extends Omit<WireProposal, 'publication'> {
  imageUrl: string | null;
  publication: PublicationStatus | null;
}

function object(value: JsonValue | undefined) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : undefined;
}

export function proposalKind(proposal: Pick<Proposal, 'kind' | 'entityType'>) {
  if (proposal.kind === 'lyrics') return 'Lyrics';
  if (proposal.kind === 'path') return 'File names';
  if (proposal.kind === 'fields') return 'Metadata';
  return proposal.entityType === 'artist' ? 'Artist photo' : 'Cover art';
}

export function proposalLyrics(proposal: Pick<Proposal, 'kind' | 'details'>) {
  const lyrics = object(proposal.details.lyrics);
  if (proposal.kind !== 'lyrics' || !lyrics) return [];
  const entries = Array.isArray(lyrics.entries)
    ? lyrics.entries
    : [lyrics.entry];
  // Never filter out a variant and thereby shift the on-wire index.
  return entries.map((value, index) => {
    const entry = object(value);
    return {
      index,
      language: typeof entry?.language === 'string'
        ? entry.language
        : 'Unknown',
      kind: typeof entry?.kind === 'string' ? entry.kind : 'main',
      synced: entry?.synced === true,
      text: Array.isArray(entry?.lines)
        ? entry.lines.map((line) => object(line)?.text ?? '').join('\n')
        : '',
    };
  });
}

/** What became of an accepted cover in the songs themselves. */
export function coverFilesText(files: ProposalFiles): string {
  const songs = files.songCount === 1 ? 'song has' : 'songs have';
  const refused = files.refused.length;
  return [
    `${files.changedCount} of ${files.songCount} ${songs} this cover`,
    ...(refused ? [`${refused} can't be changed`] : []),
    ...(files.waitingCount ? [`${files.waitingCount} not saved yet`] : []),
  ].join(', ') + '.';
}

/** What accepting a cover would leave undone. */
export function coverForecastText(
  proposal: Pick<Proposal, 'imageExt' | 'forecast'>,
): string | null {
  const { forecast, imageExt } = proposal;
  if (!forecast?.refused.length) return null;
  const refused = forecast.refused.length;
  if (refused === forecast.songCount) {
    return `This cover can be saved as cover.${imageExt}, but not into the files.`;
  }
  return `${refused} of ${forecast.songCount} songs can't be changed. The others get this cover, and it is saved as cover.${imageExt}.`;
}

/** Servers that lack the proposals right gate proposals on plugins. */
export function proposalsRight(account: Me | null): ApiRight {
  return hasRight(account, 'admin.proposals')
    ? 'admin.proposals'
    : 'admin.plugins';
}
export const proposalsFeature = 'proposals' as const;
const publicationFeature = 'proposal-publication-status';
export const refusalsFeature = 'proposal-refusals' as const;
const root = '/admin/proposals';

function proposalImageUrl(proposal: WireProposal, responseUrl: string) {
  const { kind, imageUrl } = proposal;
  if (kind !== 'cover' || typeof imageUrl !== 'string' || !imageUrl.trim()) {
    return null;
  }
  try {
    const url = resolveMediaUrl(responseUrl, imageUrl);
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
        !url.username && !url.password &&
        url.origin === new URL(responseUrl).origin
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export function createAdminProposals(
  ports: SettingsPorts & {
    song?(id: string, signal?: AbortSignal): Promise<Song>;
  },
) {
  function resolveProposal(
    proposal: WireProposal,
    responseUrl: string,
  ): Proposal {
    return {
      ...proposal,
      imageUrl: proposalImageUrl(proposal, responseUrl),
      publication: hasFeature(ports.server(), publicationFeature)
        ? proposal.publication ?? null
        : null,
    };
  }

  async function request<T>(path: string, options: ApiOptions) {
    requireAdmin(ports, proposalsRight(ports.account()), proposalsFeature);
    return await ports.api.request<T>(path, options);
  }

  async function readPage(
    { offset, openOnly, filter, day }: ProposalQuery,
    signal?: AbortSignal,
  ) {
    const params = new URLSearchParams({ offset: String(offset) });
    if (filter === 'refused') params.set('refused', 'true');
    else if (openOnly) params.set('state', 'open');
    if (filter === 'covers' || filter === 'photos') {
      params.set('kind', 'cover');
      params.set('entityType', filter === 'covers' ? 'album' : 'artist');
    }
    if (filter === 'lyrics') params.set('kind', 'lyrics');
    if (filter === 'tags' || filter === 'refused') params.set('kind', 'fields');
    if (filter === 'names') params.set('kind', 'path');
    const range = day ? dayRange(day) : null;
    if (range) {
      params.set('state', 'accepted');
      params.set('decidedFromMs', String(range.from));
      params.set('decidedToMs', String(range.to));
    }
    const { data, url } = await request<
      ApiResponse<'GET /admin/proposals'>
    >(
      `${root}?${params}`,
      { signal },
    );
    return {
      ...data,
      proposals: data.proposals.map((item) => resolveProposal(item, url)),
    };
  }
  function list(
    offset: number,
    openOnly: boolean,
    filter: ProposalFilter = 'all',
  ) {
    return createSettingsRead(
      ports,
      (signal) => readPage({ offset, openOnly, filter }, signal),
      (changes) => !!changes.proposals,
    );
  }

  /** How many tag fixes are left out of the list because their file can't take
   * them. The list with the reasons is a filter of its own. */
  function refusedCount() {
    return createSettingsRead(
      ports,
      async (signal) => {
        if (!hasFeature(ports.server(), refusalsFeature)) return 0;
        const { data } = await request<ApiResponse<'GET /admin/proposals'>>(
          `${root}?refused=true&limit=1`,
          { signal },
        );
        return data.total;
      },
      (changes) => !!changes.proposals || !!changes.libraries,
    );
  }

  const proposalPath = (id: string) => `${root}/${encodeURIComponent(id)}`;
  async function readOne(id: string, signal?: AbortSignal) {
    const { data, url } = await request<
      ApiResponse<'GET /admin/proposals/{id}'>
    >(
      proposalPath(id),
      { signal },
    );
    return resolveProposal(data.proposal, url);
  }
  function detail(id: string) {
    return createSettingsRead(
      ports,
      (signal) => readOne(id, signal),
      (changes) => {
        const ids = changes.proposals?.ids;
        return ids === '*' || !!ids?.includes(id);
      },
    );
  }

  async function decide(
    proposal: Proposal,
    decision: 'accept' | 'reject',
    lyricsEntries?: number[],
    fields?: TagField[],
    otherAccess = false,
  ) {
    const { data, url } = await request<
      ApiResponse<
        | 'POST /admin/proposals/{id}/accept'
        | 'POST /admin/proposals/{id}/reject'
      >
    >(
      `${proposalPath(proposal.id)}/${decision}`,
      {
        method: 'POST',
        priority: 'interactive',
        body: proposal.kind === 'fields' && decision === 'accept' && fields
          ? { fields }
          : proposal.kind === 'lyrics' && decision === 'accept' && lyricsEntries
          ? { lyricsEntries }
          : accessBody(otherAccess),
      },
    );
    return resolveProposal(data.proposal, url);
  }
  const accessBody = (otherAccess: boolean): Record<string, boolean> =>
    otherAccess ? { isOtherAccessAllowed: true } : {};
  async function revert(id: string, otherAccess = false) {
    requireAdmin(ports, proposalsRight(ports.account()), 'tag-fixes');
    const { data, url } = await request<
      ApiResponse<'POST /admin/proposals/{id}/revert'>
    >(
      `${proposalPath(id)}/revert`,
      {
        method: 'POST',
        priority: 'interactive',
        body: accessBody(otherAccess),
      },
    );
    return resolveProposal(data.proposal, url);
  }
  async function acceptBatch(ids: string[], otherAccess = false) {
    requireAdmin(ports, proposalsRight(ports.account()), 'tag-fixes');
    const { data, url } = await request<
      ApiResponse<'POST /admin/proposals/accept'>
    >(
      `${root}/accept`,
      {
        method: 'POST',
        priority: 'interactive',
        body: { ids, ...accessBody(otherAccess) },
      },
    );
    return data.results.map((result) => ({
      ...result,
      proposal: result.proposal ? resolveProposal(result.proposal, url) : null,
    }));
  }
  function review(
    query: ProposalQuery,
    id?: string,
    focus?: (id: string) => void,
  ) {
    return createProposalReview(
      {
        ...ports,
        readPage,
        readOne,
        decide,
        revert,
        acceptBatch,
        focus,
      },
      query,
      id,
    );
  }
  return { list, refusedCount, detail, decide, revert, acceptBatch, review };
}
