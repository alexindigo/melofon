import type { ShellRoute } from './shell.ts';

export const proposalFilters = [
  { value: 'all', label: 'All' },
  { value: 'covers', label: 'Covers' },
  { value: 'photos', label: 'Artist photos' },
  { value: 'lyrics', label: 'Lyrics' },
  { value: 'tags', label: 'Tag fixes' },
  { value: 'refused', label: "Can't be changed" },
  { value: 'names', label: 'File names' },
] as const;
export type ProposalFilter = typeof proposalFilters[number]['value'];
export interface ProposalQuery {
  filter: ProposalFilter;
  offset: number;
  openOnly: boolean;
  /** Only albums whose files moved on this day, as YYYY-MM-DD. */
  day?: string;
}

export interface OfferedFilters {
  refused: boolean;
  names: boolean;
}

/** The filters that this server can serve. */
export function offeredProposalFilters(offered: OfferedFilters) {
  return proposalFilters.filter(({ value }) =>
    value !== 'refused' && value !== 'names' || offered[value]
  );
}

/** A day of this browser's calendar, as the server's half-open range. */
export function dayRange(day: string): { from: number; to: number } | null {
  const [, year, month, date] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day) ?? [];
  // Nothing was decided before 1970, and Date takes 99 for 1999.
  if (!year || Number(year) < 1970) return null;
  const from = new Date(Number(year), Number(month) - 1, Number(date));
  if (from.getMonth() !== Number(month) - 1) return null;
  // The next midnight, also when a day has 23 or 25 hours.
  const to = new Date(from);
  to.setDate(to.getDate() + 1);
  return from.getTime() < 0 ? null : { from: from.getTime(), to: to.getTime() };
}

/** An address from elsewhere can name a filter that this server lacks. */
export function offeredProposalQuery(
  query: ProposalQuery,
  offered: OfferedFilters,
): ProposalQuery {
  if (query.filter === 'refused' && !offered.refused) {
    return { ...query, filter: 'tags', offset: 0 };
  }
  return query.filter === 'names' && !offered.names
    ? { filter: 'all', offset: 0, openOnly: query.openOnly }
    : query;
}

export function parseProposalQuery(params: URLSearchParams): ProposalQuery {
  const offset = Number(params.get('offset'));
  const filter =
    proposalFilters.find((item) => item.value === params.get('filter'))
      ?.value ?? 'all';
  const openOnly = params.get('decided') !== '1';
  const day = params.get('day');
  return {
    filter,
    offset: Number.isSafeInteger(offset) && offset > 0 ? offset : 0,
    openOnly,
    ...(filter === 'names' && !openOnly && day && dayRange(day) ? { day } : {}),
  };
}

export function formatProposalQuery(query: ProposalQuery): string {
  const params = new URLSearchParams();
  if (query.filter !== 'all') params.set('filter', query.filter);
  if (!query.openOnly) params.set('decided', '1');
  if (query.day) params.set('day', query.day);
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
