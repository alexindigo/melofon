import type { ShellRoute } from './shell.ts';

export const proposalFilters = [
  { value: 'all', label: 'All' },
  { value: 'covers', label: 'Covers' },
  { value: 'photos', label: 'Artist photos' },
  { value: 'lyrics', label: 'Lyrics' },
  { value: 'tags', label: 'Tag fixes' },
  { value: 'refused', label: "Can't be changed" },
] as const;
export type ProposalFilter = typeof proposalFilters[number]['value'];
export interface ProposalQuery {
  filter: ProposalFilter;
  offset: number;
  openOnly: boolean;
}

/** The filters that this server can serve. */
export function offeredProposalFilters(tellsRefused: boolean) {
  return proposalFilters.filter(({ value }) =>
    value !== 'refused' || tellsRefused
  );
}

/** An address from elsewhere can name a filter that this server lacks. */
export function offeredProposalQuery(
  query: ProposalQuery,
  tellsRefused: boolean,
): ProposalQuery {
  return query.filter === 'refused' && !tellsRefused
    ? { ...query, filter: 'tags', offset: 0 }
    : query;
}

export function parseProposalQuery(params: URLSearchParams): ProposalQuery {
  const offset = Number(params.get('offset'));
  return {
    filter: proposalFilters.find((item) => item.value === params.get('filter'))
      ?.value ?? 'all',
    offset: Number.isSafeInteger(offset) && offset > 0 ? offset : 0,
    openOnly: params.get('decided') !== '1',
  };
}

export function formatProposalQuery(query: ProposalQuery): string {
  const params = new URLSearchParams();
  if (query.filter !== 'all') params.set('filter', query.filter);
  if (!query.openOnly) params.set('decided', '1');
  if (query.offset) params.set('offset', String(query.offset));
  return params.size ? `?${params}` : '';
}

export function proposalDetailRoute(
  current: ShellRoute,
  id: string,
): ShellRoute {
  return {
    section: 'settings',
    view: 'proposals',
    id,
    ...(current.section === 'settings' && current.proposals
      ? { proposals: current.proposals }
      : {}),
  };
}
