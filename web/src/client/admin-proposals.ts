import type { JsonValue, Page } from '../protocol/types.ts';
import {
  adminRequest,
  createSettingsRead,
  type SettingsPorts,
} from './settings-resource.ts';

export interface Proposal {
  id: string;
  entityType: 'album' | 'song' | 'artist';
  entityId: string;
  kind: 'cover' | 'fields' | 'lyrics';
  state: 'open' | 'accepted' | 'rejected' | 'edited';
  source: string;
  confidence: 'strong' | 'medium' | 'low' | null;
  libraryId: string | null;
  origin: string;
  imageHash: string;
  imageExt: string;
  details: Record<string, JsonValue>;
  foundAtMs: number;
  decidedAtMs: number | null;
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

export const proposalsRight = 'admin.plugins';
export const proposalsFeature = 'proposals';
const root = '/admin/proposals';

export function createAdminProposals(ports: SettingsPorts) {
  function list(offset: number, openOnly: boolean) {
    const params = new URLSearchParams({ offset: String(offset) });
    if (openOnly) params.set('state', 'open');
    return createSettingsRead(
      ports,
      (signal) =>
        adminRequest<Page & { proposals: Proposal[] }>(
          ports,
          proposalsRight,
          `${root}?${params}`,
          { signal },
          proposalsFeature,
        ),
      (changes) => !!changes.proposals,
    );
  }

  const proposalPath = (id: string) => `${root}/${encodeURIComponent(id)}`;
  function detail(id: string) {
    return createSettingsRead(ports, async function read(signal) {
      const { proposal } = await adminRequest<{ proposal: Proposal }>(
        ports,
        proposalsRight,
        proposalPath(id),
        { signal },
        proposalsFeature,
      );
      return proposal;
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
    const { proposal: receipt } = await adminRequest<{ proposal: Proposal }>(
      ports,
      proposalsRight,
      `${proposalPath(proposal.id)}/${decision}`,
      {
        method: 'POST',
        priority: 'interactive',
        body:
          proposal.kind === 'lyrics' && decision === 'accept' && lyricsEntries
            ? { lyricsEntries }
            : {},
      },
      proposalsFeature,
    );
    return receipt;
  }
  return { list, detail, decide };
}
