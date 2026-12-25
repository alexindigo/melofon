import type {
  Proposal as WireProposal,
  PublicationStatus,
} from '../protocol/admin.ts';
import { hasFeature, hasRight } from '../protocol/capabilities.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type { ApiRight, JsonValue, Me } from '../protocol/types.ts';
import { resolveMediaUrl } from '../protocol/urls.ts';
import type { ApiOptions } from './api.ts';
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

/** Servers that lack the proposals right gate proposals on plugins. */
export function proposalsRight(account: Me | null): ApiRight {
  return hasRight(account, 'admin.proposals')
    ? 'admin.proposals'
    : 'admin.plugins';
}
export const proposalsFeature = 'proposals' as const;
const publicationFeature = 'proposal-publication-status';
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

export function createAdminProposals(ports: SettingsPorts) {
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

  function list(offset: number, openOnly: boolean) {
    const params = new URLSearchParams({ offset: String(offset) });
    if (openOnly) params.set('state', 'open');
    return createSettingsRead(
      ports,
      async function read(signal) {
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
      },
      (changes) => !!changes.proposals,
    );
  }

  const proposalPath = (id: string) => `${root}/${encodeURIComponent(id)}`;
  function detail(id: string) {
    return createSettingsRead(ports, async function read(signal) {
      const { data, url } = await request<
        ApiResponse<'GET /admin/proposals/{id}'>
      >(
        proposalPath(id),
        { signal },
      );
      return resolveProposal(data.proposal, url);
    }, (changes) => {
      const ids = changes.proposals?.ids;
      return ids === '*' || !!ids?.includes(id);
    });
  }

  async function decide(
    proposal: Proposal,
    decision: 'accept' | 'reject',
    lyricsEntries?: number[],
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
        body:
          proposal.kind === 'lyrics' && decision === 'accept' && lyricsEntries
            ? { lyricsEntries }
            : {},
      },
    );
    return resolveProposal(data.proposal, url);
  }
  return { list, detail, decide };
}
