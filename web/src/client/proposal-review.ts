import type { TagField } from '../protocol/admin.ts';
import { hasFeature } from '../protocol/capabilities.ts';
import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type { Song } from '../protocol/types.ts';
import type { Proposal } from './admin-proposals.ts';
import {
  proposalError,
  proposalFieldChecked,
  proposalFields,
  tagFix,
  tagFixCanApply,
  tagFixChoiceLocked,
} from './proposal-fields.ts';
import { movesFiles, needsAccess } from './proposal-names.ts';
import type { ProposalQuery } from './proposal-query.ts';
import { createSettingsRead, type SettingsPorts } from './settings-resource.ts';
import { createState } from './state.ts';

type Page = Omit<ApiResponse<'GET /admin/proposals'>, 'proposals'> & {
  proposals: Proposal[];
};
export interface ReviewResult {
  id: string;
  proposal: Proposal | null;
  error: { code: string; message: string } | null;
}

export function allProposalsSelected(
  selected: string[],
  selectable: string[],
): boolean {
  const ids = new Set(selected);
  return selectable.length > 0 && selectable.every((id) => ids.has(id));
}

export function applyFixesLabel(count: number): string {
  return `Apply ${count} ${count === 1 ? 'fix' : 'fixes'}`;
}

/** What the button for everything selected does. */
export function batchLabel(selected: Pick<Proposal, 'kind'>[]): string {
  const albums = selected.filter(movesFiles).length;
  if (!albums) return applyFixesLabel(selected.length);
  return albums === selected.length
    ? `Move ${albums} ${albums === 1 ? 'album' : 'albums'}`
    : `Accept ${selected.length}`;
}

/** No response is not a failure receipt: the server may have committed it. */
export function unansweredProposalResults(
  requested: string[],
  confirmed: ReviewResult[],
): ReviewResult[] {
  const answered = new Set(confirmed.map((result) => result.id));
  return requested.filter((id) => !answered.has(id)).map((id) => ({
    id,
    proposal: null,
    error: {
      code: 'outcome_unknown',
      message:
        'Outcome unknown. The server may have received this request. Refresh to check its state.',
    },
  }));
}

export function proposalPageChanged(
  pinned: string[],
  received: string[],
): boolean {
  return pinned.length !== received.length ||
    pinned.some((id, index) => id !== received[index]);
}

export function toggleProposalSelection(
  selected: string[],
  id: string,
  checked: boolean,
): string[] {
  return checked
    ? [...new Set([...selected, id])]
    : selected.filter((value) => value !== id);
}

export function proposalBatchResults(
  selected: string[],
  results: ReviewResult[],
) {
  // An already applied fix has nothing left to retry here, only Undo.
  const settled = new Set(
    results.filter((item) =>
      item.proposal && !item.error || item.error?.code === 'proposal_applied'
    ).map((item) => item.id),
  );
  return {
    selected: selected.filter((id) => !settled.has(id)),
    errors: Object.fromEntries(
      results.filter((item) => item.error).map((item) => [
        item.id,
        proposalError(new ApiError(409, item.error!)),
      ]),
    ),
  };
}

export function nextProposalRow(
  ids: string[],
  decided: string[],
): string | undefined {
  const last = Math.max(...decided.map((id) => ids.indexOf(id)));
  return ids.slice(last + 1).find((id) => !decided.includes(id)) ??
    ids.find((id) => !decided.includes(id)) ?? ids.at(-1);
}

/** The catalog cancels readers when it invalidates a song batch. That is not
 * evidence of a missing song. Rejoin its fresh scope; only an actual 404 is
 * absence, and session/page cancellation must still leave immediately. */
export async function readProposalSong(
  song: (id: string, signal?: AbortSignal) => Promise<Song>,
  id: string,
  signal: AbortSignal,
  current: () => boolean,
): Promise<Song | null> {
  while (current()) {
    signal.throwIfAborted();
    try {
      return await song(id, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!current()) throw error;
      if (error instanceof ApiError && error.status === 404) return null;
      if (error instanceof DOMException && error.name === 'AbortError') {
        continue;
      }
      throw error;
    }
  }
  throw new DOMException('Session changed', 'AbortError');
}

/** A view-scoped workflow. Page membership stays fixed while decisions refresh
 * from the server, so a decision cannot shift the following rows under a user. */
export function createProposalReview(
  ports: SettingsPorts & {
    readPage(query: ProposalQuery, signal: AbortSignal): Promise<Page>;
    readOne(id: string, signal?: AbortSignal): Promise<Proposal>;
    song?(id: string, signal?: AbortSignal): Promise<Song>;
    decide(
      proposal: Proposal,
      decision: 'accept' | 'reject',
      lyrics?: number[],
      fields?: TagField[],
      otherAccess?: boolean,
    ): Promise<Proposal>;
    revert(id: string, otherAccess?: boolean): Promise<Proposal>;
    acceptBatch(ids: string[], otherAccess?: boolean): Promise<ReviewResult[]>;
    focus?(id: string): void;
  },
  query: ProposalQuery,
  detailId?: string,
) {
  const state = (ports.factory ?? createState)({
    selected: [] as string[],
    excluded: {} as Record<string, TagField[]>,
    expanded: [] as string[],
    busy: false,
    errors: {} as Record<string, string>,
    readOnly: false,
    readOnlyLibraries: [] as string[],
    /** The second yes, for folders that can't be like the old ones. */
    accessAllowed: [] as string[],
  });
  let ids: string[] | undefined;
  const known = new Map<string, Proposal>();
  const generation = ports.api.generation;
  let active = true;
  function current() {
    return active && ports.api.generation === generation;
  }
  const resource = createSettingsRead(ports, async function read(signal) {
    const page = detailId
      ? {
        proposals: [await ports.readOne(detailId, signal)],
        total: 1,
        offset: 0,
        limit: 1,
      }
      : await ports.readPage(query, signal);
    // An empty page has no rows that new ones could shift.
    if (!ids?.length) ids = page.proposals.map((proposal) => proposal.id);
    const received = new Map(
      page.proposals.map((proposal) => [proposal.id, proposal]),
    );
    const proposals = await Promise.all(ids.map(async (id) => {
      try {
        const proposal = received.get(id) ?? await ports.readOne(id, signal);
        known.set(id, proposal);
        return { proposal, unavailable: false };
      } catch (error) {
        if (
          error instanceof ApiError && error.status === 404 && known.has(id)
        ) {
          return { proposal: known.get(id)!, unavailable: true };
        }
        throw error;
      }
    }));
    const songs = await Promise.all(proposals.map(async ({ proposal }) => {
      return !tagFix(proposal) || !ports.song ? null : await readProposalSong(
        ports.song,
        proposal.entityId,
        signal,
        current,
      );
    }));
    if (current()) {
      const unavailable = proposals.filter((row) => row.unavailable).map((
        row,
      ) => row.proposal.id);
      state.update({
        selected: state.state.selected.filter((id) =>
          !unavailable.includes(id) || !!state.state.errors[id]
        ),
      });
    }
    return {
      ...page,
      ids: ids.slice(),
      freshIds: page.proposals.map((proposal) => proposal.id),
      rows: Object.fromEntries(proposals.map((proposal, index) => [
        proposal.proposal.id,
        { ...proposal, song: songs[index] },
      ])),
    };
  }, (changes) => !!changes.proposals || !!changes.libraries);

  function enabled(): boolean {
    return hasFeature(ports.server(), 'tag-fixes');
  }
  function selectable(): string[] {
    return (resource.state.data?.ids ?? []).filter((id) => {
      const proposal = resource.state.data!.rows[id].proposal;
      return !resource.state.data!.rows[id].unavailable && enabled() &&
        tagFixCanApply(proposal) &&
        (movesFiles(proposal) ||
          tagFix(proposal) && proposalFields(proposal).length > 0);
    });
  }
  /** Of these, the ones that still wait for the second yes. */
  function accessMissing(ids: string[]): string[] {
    return ids.filter((id) => {
      const row = resource.state.data?.rows[id];
      return row && needsAccess(row.proposal) &&
        !state.state.accessAllowed.includes(id);
    });
  }
  function allowAccess(ids: string[], allowed: boolean) {
    if (state.state.busy) return;
    state.update({
      accessAllowed: ids.reduce(
        (all, id) => toggleProposalSelection(all, id, allowed),
        state.state.accessAllowed,
      ),
    });
  }
  function select(id: string, checked: boolean) {
    if (state.state.busy || checked && !selectable().includes(id)) return;
    state.update({
      selected: toggleProposalSelection(state.state.selected, id, checked),
    });
  }
  function selectPage(checked: boolean) {
    if (!state.state.busy) {
      state.update({ selected: checked ? selectable() : [] });
    }
  }
  function selectField(id: string, field: TagField, checked: boolean) {
    const proposal = resource.state.data?.rows[id]?.proposal;
    if (!state.state.busy && proposal && !tagFixChoiceLocked(proposal)) {
      const chosen = selectedFields(proposal);
      const previous = excludedFields(id) ??
        proposalFields(proposal).map((item) => item.field).filter((item) =>
          !chosen.includes(item)
        );
      state.update({
        excluded: {
          ...state.state.excluded,
          [id]: checked
            ? previous.filter((value) => value !== field)
            : [...new Set([...previous, field])],
        },
      });
    }
  }
  function excludedFields(id: string): TagField[] | undefined {
    return state.state.excluded[id];
  }
  function fieldsExpanded(id: string) {
    return !!detailId || state.state.expanded.includes(id);
  }
  function toggleFields(id: string) {
    if (!state.state.busy) {
      state.update({
        expanded: toggleProposalSelection(
          state.state.expanded,
          id,
          !fieldsExpanded(id),
        ),
      });
    }
  }
  function selectedFields(proposal: Proposal) {
    return proposalFields(proposal).map((item) => item.field).filter((field) =>
      proposalFieldChecked(proposal, field, excludedFields(proposal.id))
    );
  }
  function libraryKey(id: string) {
    return resource.state.data?.rows[id]?.proposal.libraryId ?? id;
  }
  function readOnlyFor(id: string) {
    return state.state.readOnlyLibraries.includes(libraryKey(id));
  }
  function readOnlyError(error: unknown, ids: string[]) {
    if (error instanceof ApiError && error.code === 'library_read_only') {
      state.update({
        readOnly: true,
        readOnlyLibraries: [
          ...new Set([
            ...state.state.readOnlyLibraries,
            ...ids.map(libraryKey),
          ]),
        ],
      });
      return true;
    }
    return false;
  }
  function nextSuggestionsAvailable(): boolean {
    const page = resource.state.data;
    return !detailId && !!page && (
      proposalPageChanged(page.ids, page.freshIds) ||
      query.openOnly && page.ids.length > 0 &&
        page.ids.every((id) =>
          page.rows[id].unavailable || page.rows[id].proposal.state !== 'open'
        )
    );
  }
  async function loadNext(go: (offset: number) => void): Promise<void> {
    if (!current() || state.state.busy || resource.state.busy || detailId) {
      return;
    }
    // Open results may have shifted before a nonzero offset too. Start from
    // their fresh first page, keeping that offset change in the address.
    if (query.offset) {
      go(0);
      return;
    }
    ids = undefined;
    known.clear();
    state.update({
      selected: [],
      excluded: {},
      expanded: [],
      errors: {},
      accessAllowed: [],
    });
    await resource.refresh();
  }
  async function run(
    action: 'accept' | 'reject' | 'revert',
    requested: string[],
    partial = false,
  ) {
    if (
      !current() || state.state.busy || resource.state.error ||
      !requested.length
    ) return;
    if (!enabled() && action !== 'reject') return;
    const rows = resource.state.data?.rows;
    if (!rows) return;
    state.update({ busy: true, errors: {} });
    const results: ReviewResult[] = [];
    try {
      const batched = action === 'accept' && !partial && requested.length > 1
        ? requested.filter((id) =>
          !rows[id].unavailable &&
          selectedFields(rows[id].proposal).length ===
            proposalFields(rows[id].proposal).length
        )
        : [];
      // The second yes counts for a whole request, so it goes only with those
      // that somebody gave it to.
      const allowed = (id: string) => state.state.accessAllowed.includes(id);
      for (const otherAccess of [false, true]) {
        const part = batched.filter((id) => allowed(id) === otherAccess);
        for (let index = 0; index < part.length; index += 200) {
          results.push(
            ...await ports.acceptBatch(
              part.slice(index, index + 200),
              otherAccess,
            ),
          );
        }
      }
      for (const id of requested.filter((id) => !batched.includes(id))) {
        try {
          if (rows[id].unavailable) {
            throw new ApiError(404, {
              code: 'not_found',
              message: 'This suggestion is no longer available.',
            });
          }
          if (
            action === 'accept' && !movesFiles(rows[id].proposal) &&
            !selectedFields(rows[id].proposal).length
          ) {
            throw new ApiError(400, {
              code: 'invalid_field',
              message: 'Choose at least one field.',
            });
          }
          const proposal = action === 'revert'
            ? await ports.revert(id, allowed(id))
            : await ports.decide(
              rows[id].proposal,
              action,
              undefined,
              action === 'accept'
                ? selectedFields(rows[id].proposal)
                : undefined,
              action === 'accept' && allowed(id),
            );
          results.push({ id, proposal, error: null });
        } catch (error) {
          if (!current()) return;
          if (!(error instanceof ApiError)) {
            results.push(...unansweredProposalResults([id], []));
            continue;
          }
          readOnlyError(error, [id]);
          results.push({
            id,
            proposal: null,
            error: {
              code: error instanceof ApiError ? error.code : 'request_failed',
              message: proposalError(error),
            },
          });
        }
      }
    } catch {
      if (!current()) return;
      results.push(...unansweredProposalResults(requested, results));
    }
    try {
      if (!current()) return;
      const result = {
        ...proposalBatchResults(state.state.selected, results),
        // A yes was for this request. Undo can make other folders.
        accessAllowed: state.state.accessAllowed.filter((id) =>
          !requested.includes(id)
        ),
      };
      for (const item of results) {
        if (item.error?.code === 'library_read_only') {
          readOnlyError(new ApiError(409, item.error), [item.id]);
          delete result.errors[item.id];
        }
      }
      state.update(result);
      await resource.refresh();
      if (current()) {
        const successful = results.filter((item) =>
          item.proposal && !item.error
        ).map((item) => item.id);
        const next = successful.length
          ? nextProposalRow(ids ?? [], successful)
          : undefined;
        if (next) ports.focus?.(next);
      }
    } finally {
      if (current()) state.update({ busy: false });
    }
  }
  function dispose() {
    active = false;
    resource.dispose();
  }
  return {
    get state() {
      return state.state;
    },
    get read() {
      return resource.state;
    },
    enabled,
    selectable,
    select,
    selectPage,
    selectField,
    excludedFields,
    fieldsExpanded,
    toggleFields,
    selectedFields,
    readOnlyFor,
    accessMissing,
    allowAccess,
    nextSuggestionsAvailable,
    loadNext,
    run,
    refresh: resource.refresh,
    dispose,
  };
}
