import type { JSX } from '@solidjs/web';
import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import {
  coverFilesText,
  coverForecastText,
  type Proposal,
  proposalKind,
  proposalLyrics,
  refusalsFeature,
} from '../../../client/admin-proposals.ts';
import { fileNamesFeature } from '../../../client/admin-file-names.ts';
import {
  accessText,
  movesFiles,
  needsAccess,
} from '../../../client/proposal-names.ts';
import { refusedFixesText, tagFix } from '../../../client/proposal-fields.ts';
import {
  allProposalsSelected,
  batchLabel,
} from '../../../client/proposal-review.ts';
import {
  offeredProposalFilters,
  offeredProposalQuery,
  parseProposalQuery,
  proposalDetailRoute,
  type ProposalQuery,
} from '../../../client/proposal-query.ts';
import type { FileMoves, ProposalFiles } from '../../../protocol/admin.ts';
import { absoluteHttpUrl } from '../../../protocol/urls.ts';
import { RouteLink } from '../../components/LibraryParts.tsx';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';
import { Select } from '../../primitives/Select.tsx';
import { MovesProgress, NamesRow, useMoves } from './FileNamesParts.tsx';
import {
  TagFixActions,
  TagFixFields,
  TagFixHeading,
  TagFixStatus,
} from './TagFixParts.tsx';
import {
  settingsDate,
  SettingsError,
  SettingsReadStatus,
  useSettingsAction,
} from './SettingsParts.tsx';

const route = { section: 'settings', view: 'proposals' } as const;

function ProposalPage(
  props: {
    query: ProposalQuery;
    moves: FileMoves | null;
    go(offset: number): void;
  },
) {
  const app = useApp();
  const headings = new Map<string, HTMLHeadingElement>();
  const review = app.adminProposals.review(
    props.query,
    undefined,
    (id) => headings.get(id)?.focus({ preventScroll: true }),
  );
  onCleanup(review.dispose);
  const selected = () =>
    review.state.selected.flatMap((id) =>
      review.read.data?.rows[id]?.proposal ?? []
    );
  const accessWanted = () =>
    selected().filter(needsAccess).map((proposal) => proposal.id);
  return (
    <>
      <SettingsReadStatus state={review.read} retry={review.refresh} />
      <Show when={review.state.readOnly}>
        <p role='status' class='settings-notice'>
          A library is read-only. Its tag fixes cannot be applied or undone.
        </p>
      </Show>
      <Show
        when={review.enabled() && props.query.filter !== 'covers' &&
          props.query.filter !== 'photos' &&
          props.query.filter !== 'lyrics' && props.query.filter !== 'refused'}
      >
        <div
          class='proposal-batch-bar'
          aria-label={props.query.filter === 'names'
            ? 'Selected albums'
            : 'Selected tag fixes'}
        >
          <label class='settings-action-row'>
            <input
              type='checkbox'
              aria-label='Select all on this page'
              checked={allProposalsSelected(
                review.state.selected,
                review.selectable(),
              )}
              disabled={review.state.busy || !review.selectable().length}
              onChange={(event) =>
                review.selectPage(event.currentTarget.checked)}
            />
            Select all on this page
          </label>
          <div class='proposal-batch-actions'>
            <Show when={review.state.selected.length}>
              <Button
                disabled={!review.state.selected.length || review.state.busy ||
                  review.read.busy || !!review.read.error ||
                  review.state.selected.every(review.readOnlyFor) ||
                  review.accessMissing(review.state.selected).length > 0}
                onClick={() =>
                  void review.run('accept', [...review.state.selected])}
              >
                {batchLabel(selected())}
              </Button>
              <Button
                disabled={!review.state.selected.length || review.state.busy ||
                  review.read.busy || !!review.read.error}
                onClick={() =>
                  void review.run('reject', [...review.state.selected])}
              >
                Dismiss {review.state.selected.length}
              </Button>
            </Show>
          </div>
          <Show when={accessWanted().length}>
            <div class='settings-notice path-access'>
              <p>{accessText}</p>
              <label class='settings-action-row'>
                <input
                  type='checkbox'
                  checked={!review.accessMissing(accessWanted()).length}
                  disabled={review.state.busy}
                  onChange={(event) =>
                    review.allowAccess(
                      accessWanted(),
                      event.currentTarget.checked,
                    )}
                />
                Move the selected albums anyway
              </label>
            </div>
          </Show>
        </div>
      </Show>
      <Show when={review.read.data}>
        {(page) => (
          <>
            <ul class='settings-list settings-library-list'>
              <For
                each={page().ids}
                fallback={<li>No matching proposals.</li>}
              >
                {(id) => {
                  const proposal = () => page().rows[id].proposal;
                  return (
                    <li data-proposal={id}>
                      <Show when={movesFiles(proposal())}>
                        <NamesRow
                          id={id}
                          review={review}
                          moves={props.moves}
                          isSelectable
                          heading={(element) => headings.set(id, element)}
                        />
                      </Show>
                      <Show
                        when={tagFix(proposal()) && review.enabled()}
                        fallback={
                          <Show when={!movesFiles(proposal())}>
                            <h3>
                              <RouteLink
                                route={{ ...route, id, proposals: props.query }}
                              >
                                {proposalKind(proposal())}
                              </RouteLink>
                            </h3>
                          </Show>
                        }
                      >
                        <div class='tag-fix-top'>
                          <input
                            type='checkbox'
                            aria-label='Select tag fix'
                            checked={review.state.selected.includes(id)}
                            disabled={!review.selectable().includes(id) &&
                                !review.state.selected.includes(id) ||
                              review.state.busy}
                            onChange={(event) =>
                              review.select(id, event.currentTarget.checked)}
                          />
                          <TagFixHeading
                            id={id}
                            review={review}
                            heading={(element) => headings.set(id, element)}
                          />
                          <TagFixActions id={id} review={review} />
                        </div>
                        <TagFixFields proposal={proposal()} review={review} />
                        <TagFixStatus id={id} review={review} />
                      </Show>
                      <Show
                        when={!movesFiles(proposal()) &&
                          (!tagFix(proposal()) || !review.enabled())}
                      >
                        <p>{proposal().origin}</p>
                        <p class='settings-secondary'>
                          {proposal().source} / {proposal().state} /{' '}
                          {settingsDate(proposal().foundAtMs)}
                        </p>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
            <Show when={review.nextSuggestionsAvailable()}>
              <Button
                class='proposal-next-suggestions'
                disabled={review.state.busy || review.read.busy}
                onClick={() => void review.loadNext(props.go)}
              >
                Show the next suggestions
              </Button>
            </Show>
            <Show when={page().offset > 0 || page().total > page().limit}>
              <div class='settings-action-row'>
                <Button
                  disabled={!page().offset}
                  onClick={() =>
                    props.go(Math.max(0, page().offset - page().limit))}
                >
                  Previous
                </Button>
                <span>{page().total} proposals</span>
                <Button
                  disabled={page().offset + page().limit >= page().total}
                  onClick={() => props.go(page().offset + page().limit)}
                >
                  Next
                </Button>
              </div>
            </Show>
          </>
        )}
      </Show>
    </>
  );
}

function RefusedFixes(props: { show(): void }) {
  const refused = useApp().adminProposals.refusedCount();
  onCleanup(refused.dispose);
  return (
    <Show when={refused.state.data}>
      {(count) => (
        <p class='settings-notice proposal-refused' role='status'>
          {refusedFixesText(count())}{' '}
          <Button onClick={() => props.show()}>Show them</Button>
        </p>
      )}
    </Show>
  );
}

/** The moves are read once for the page, whichever filter shows it. */
function MovingAlbums(
  props: { children: (moves: () => FileMoves | null) => JSX.Element },
) {
  const moves = useMoves();
  return (
    <>
      <MovesProgress moves={moves} />
      {props.children(() => moves.state.data)}
    </>
  );
}

function ProposalList() {
  const app = useApp();
  const offered = () => ({
    refused: app.featureAvailable(refusalsFeature),
    names: app.featureAvailable(fileNamesFeature),
  });
  const page = createMemo(() => {
    const current = app.route();
    return offeredProposalQuery(
      current.section === 'settings' && current.proposals
        ? current.proposals
        : parseProposalQuery(new URLSearchParams()),
      offered(),
    );
  });
  function setPage(query: ProposalQuery) {
    app.navigate({ ...route, proposals: query });
  }
  return (
    <section class='settings-card' aria-label='Suggestions'>
      <p>
        Review artwork, metadata, lyrics and file names proposed by providers or
        found in your library.
      </p>
      <Select
        label='Suggestion type'
        options={offeredProposalFilters(offered())}
        value={page().filter}
        onChange={(filter) =>
          setPage({ filter, offset: 0, openOnly: page().openOnly })}
      />
      <label class='settings-action-row'>
        <input
          type='checkbox'
          aria-label='Include decided proposals'
          checked={!page().openOnly}
          onChange={(event) =>
            setPage({
              filter: page().filter,
              offset: 0,
              openOnly: !event.currentTarget.checked,
            })}
        />
        Include decided proposals
      </label>
      <Show when={page().filter === 'names' && !page().openOnly}>
        <label class='settings-action-row'>
          Moved on
          <input
            type='date'
            name='day'
            value={page().day ?? ''}
            onChange={(event) =>
              setPage({
                filter: 'names',
                offset: 0,
                openOnly: false,
                day: event.currentTarget.value || undefined,
              })}
          />
        </label>
      </Show>
      <Show when={page().filter === 'all' || page().filter === 'tags'}>
        <RefusedFixes
          show={() => setPage({ ...page(), offset: 0, filter: 'refused' })}
        />
      </Show>
      <Show when={page()} keyed>
        {(page) => {
          const show = (moves: () => FileMoves | null) => (
            <ProposalPage
              query={page}
              moves={moves()}
              go={(offset) => setPage({ ...page, offset })}
            />
          );
          return offered().names && (page.filter === 'names' ||
              page.filter === 'all')
            ? <MovingAlbums>{show}</MovingAlbums>
            : show(() => null);
        }}
      </Show>
    </section>
  );
}

function TagFixPanel(props: { id: string }) {
  const app = useApp();
  const query = parseProposalQuery(new URLSearchParams());
  let heading: HTMLHeadingElement | undefined;
  const review = app.adminProposals.review(
    query,
    props.id,
    () => heading?.focus({ preventScroll: true }),
  );
  onCleanup(review.dispose);
  return (
    <>
      <SettingsReadStatus state={review.read} retry={review.refresh} />
      <Show when={review.state.readOnly}>
        <p role='status' class='settings-notice'>
          A library is read-only. Its tag fixes cannot be applied or undone.
        </p>
      </Show>
      <Show when={review.read.data}>
        {(page) => (
          <section
            class='settings-card'
            aria-label='Proposal details'
            data-proposal={props.id}
          >
            <h2>Tag fix</h2>
            <TagFixHeading
              id={props.id}
              review={review}
              heading={(element) => heading = element}
            />
            <p class='settings-secondary'>
              {page().rows[props.id].proposal.source} /{' '}
              {page().rows[props.id].proposal.state} /{' '}
              {settingsDate(page().rows[props.id].proposal.foundAtMs)}
            </p>
            <fieldset class='proposal-variants'>
              <legend>Choose fields to apply</legend>
              <TagFixFields
                proposal={page().rows[props.id].proposal}
                review={review}
              />
            </fieldset>
            <TagFixActions
              id={props.id}
              review={review}
              showFieldToggle={false}
            />
            <TagFixStatus id={props.id} review={review} />
          </section>
        )}
      </Show>
    </>
  );
}

function NamesPanel(props: { id: string }) {
  const app = useApp();
  const moves = useMoves();
  let heading: HTMLHeadingElement | undefined;
  const review = app.adminProposals.review(
    parseProposalQuery(new URLSearchParams()),
    props.id,
    () => heading?.focus({ preventScroll: true }),
  );
  onCleanup(review.dispose);
  return (
    <>
      <SettingsReadStatus state={review.read} retry={review.refresh} />
      <Show when={review.read.data}>
        <section
          class='settings-card'
          aria-label='Proposal details'
          data-proposal={props.id}
        >
          <h2>File names</h2>
          <NamesRow
            id={props.id}
            review={review}
            moves={moves.state.data}
            isSelectable={false}
            open
            heading={(element) => heading = element}
          />
        </section>
      </Show>
    </>
  );
}

function ProposalDecision(props: {
  proposal: Proposal;
  pending: boolean;
  legacyQueued: boolean;
  refreshing: boolean;
  decided(proposal: Proposal, accepted: boolean): void;
}) {
  const app = useApp();
  const variants = createMemo(() => proposalLyrics(props.proposal));
  const [excluded, setExcluded] = createSignal<number[]>([]);
  const selected = () =>
    variants().map(({ index }) => index).filter((index) =>
      !excluded().includes(index)
    );
  const action = useSettingsAction();
  const canDecide = () =>
    !props.legacyQueued && (
      props.proposal.state === 'open' ||
      props.proposal.state === 'accepted' &&
        props.proposal.publication?.state === 'failed'
    );
  const canAccept = () => canDecide() && !props.proposal.refusal;
  const disabled = () => action.busy() || props.pending || props.refreshing;
  function decide(decision: 'accept' | 'reject') {
    void action.run(
      () => app.adminProposals.decide(props.proposal, decision, selected()),
      (receipt) => props.decided(receipt, decision === 'accept'),
    );
  }
  return (
    <>
      <Show when={variants().length > 0}>
        <fieldset
          class='proposal-variants'
          disabled={disabled() || !canAccept()}
        >
          <legend>Lyrics variants</legend>
          <For each={variants()} keyed={(variant) => variant.index}>
            {(variant) => (
              <div class='proposal-variant'>
                <label class='settings-action-row'>
                  <input
                    type='checkbox'
                    checked={!excluded().includes(variant().index)}
                    onChange={(event) => {
                      setExcluded((current) =>
                        event.currentTarget.checked
                          ? current.filter((index) => index !== variant().index)
                          : [...current, variant().index]
                      );
                    }}
                  />
                  {variant().language} / {variant().kind} /{' '}
                  {variant().synced ? 'Synced' : 'Plain text'}
                </label>
                <p>{variant().text}</p>
              </div>
            )}
          </For>
        </fieldset>
      </Show>
      <Show when={canDecide() && props.proposal.refusal}>
        {(refusal) => (
          <p role='status' class='settings-notice'>
            These lyrics can't be saved into the song's file.{' '}
            {refusal().message}
          </p>
        )}
      </Show>
      <Show when={canDecide()}>
        <div class='settings-action-row'>
          <Show when={canAccept()}>
            <Button
              variant='primary'
              disabled={disabled() ||
                (props.proposal.kind === 'lyrics' && !selected().length)}
              onClick={() => decide('accept')}
            >
              Accept proposal
            </Button>
          </Show>
          <Button
            class='settings-danger'
            disabled={disabled()}
            onClick={() => decide('reject')}
          >
            Reject proposal
          </Button>
        </div>
      </Show>
      <SettingsError message={action.error()} />
    </>
  );
}

function LoadingProposalImage(props: { url: string; alt: string }) {
  const [state, setState] = createSignal<'loading' | 'loaded' | 'failed'>(
    'loading',
  );
  return (
    <>
      <Show when={state() !== 'failed'}>
        <img
          class={state() === 'loaded' ? 'proposal-preview-loaded' : undefined}
          alt={props.alt}
          onLoad={() => setState('loaded')}
          onError={() => setState('failed')}
          src={props.url}
        />
      </Show>
      <Show when={state() !== 'loaded'}>
        <span role='status'>
          {state() === 'loading' ? 'Loading preview' : 'Preview unavailable'}
        </span>
      </Show>
    </>
  );
}

/** Songs that keep their own picture, each with the reason. */
function CoverFiles(
  props: { text: string; refused: ProposalFiles['refused'] },
) {
  return (
    <div class='proposal-files'>
      <p role='status'>{props.text}</p>
      <Show when={props.refused.length}>
        <ul class='settings-list'>
          <For each={props.refused}>
            {(song) => (
              <li>
                <strong>{song.title}</strong>
                <p class='settings-secondary'>{song.message}</p>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}

function ProposalPreview(props: { proposal: Proposal }) {
  return (
    <div class='proposal-preview'>
      <Show
        when={props.proposal.imageUrl}
        keyed
        fallback={<span role='status'>Preview unavailable</span>}
      >
        {(url) => (
          <LoadingProposalImage
            url={url}
            alt={`${proposalKind(props.proposal)} candidate`}
          />
        )}
      </Show>
    </div>
  );
}

function ProposalEvidence(props: { proposal: Proposal }) {
  const artwork = () => props.proposal.kind === 'cover';
  const source = () =>
    artwork() ? absoluteHttpUrl(props.proposal.origin)?.href : undefined;
  // The API leaves field payloads and artwork evidence source-specific.
  const entries = () => Object.entries(props.proposal.details);
  return (
    <>
      <p>
        Origin:{' '}
        <Show when={source()} fallback={props.proposal.origin}>
          {(url) => (
            <a href={url()} target='_blank' rel='noopener noreferrer'>
              {props.proposal.origin}
            </a>
          )}
        </Show>
      </p>
      <Show when={artwork()}>
        <p>
          Stored image: {props.proposal.imageHash}.{props.proposal.imageExt}
        </p>
      </Show>
      <Show when={artwork() || props.proposal.kind === 'fields'}>
        <h3>{artwork() ? 'Source evidence' : 'Proposed metadata'}</h3>
        <Show when={entries().length} fallback={<p>No details supplied.</p>}>
          <dl class='settings-metrics proposal-evidence'>
            <For each={entries()}>
              {([key, value]) => (
                <div>
                  <dt>{key}</dt>
                  <dd>
                    {typeof value === 'string' ? value : JSON.stringify(value)}
                  </dd>
                </div>
              )}
            </For>
          </dl>
        </Show>
      </Show>
    </>
  );
}

function ProposalDetail(
  props: {
    id: string;
    legacyQueued: boolean;
    decided(proposal: Proposal, accepted: boolean): void;
  },
) {
  const app = useApp();
  const detail = app.adminProposals.detail(props.id);
  const backRoute = () => {
    const current = app.route();
    return {
      ...route,
      proposals: current.section === 'settings' ? current.proposals : undefined,
    };
  };
  onCleanup(detail.dispose);
  return (
    <>
      <RouteLink class='settings-back' route={backRoute()}>
        All suggestions
      </RouteLink>
      <SettingsReadStatus state={detail.state} retry={detail.refresh} />
      <Show when={detail.state.data}>
        {(proposal) => (
          <Show
            when={(tagFix(proposal()) || movesFiles(proposal())) &&
              app.featureAvailable('tag-fixes')}
            fallback={
              <section class='settings-card' aria-label='Proposal details'>
                <h2>{proposalKind(proposal())}</h2>
                <p role='status'>
                  State:{' '}
                  {props.legacyQueued && proposal().publication === null &&
                      proposal().state === 'open'
                    ? 'Open (publication queued)'
                    : proposal().state}
                  {proposal().publication?.state === 'pending' &&
                    ' - Publishing...'}
                </p>
                <SettingsError
                  message={proposal().publication?.error?.message}
                />
                <Show when={proposal().files}>
                  {(files) => (
                    <CoverFiles
                      text={coverFilesText(files())}
                      refused={files().refused}
                    />
                  )}
                </Show>
                <Show
                  when={proposal().state === 'open' &&
                    coverForecastText(proposal())}
                >
                  {(text) => (
                    <CoverFiles
                      text={text()}
                      refused={proposal().forecast!.refused}
                    />
                  )}
                </Show>
                <dl class='settings-metrics'>
                  <div>
                    <dt>Source</dt>
                    <dd>{proposal().source}</dd>
                  </div>
                  <div>
                    <dt>Confidence</dt>
                    <dd>{proposal().confidence ?? 'Not rated'}</dd>
                  </div>
                  <div>
                    <dt>Found</dt>
                    <dd>{settingsDate(proposal().foundAtMs)}</dd>
                  </div>
                </dl>
                <Show when={proposal().kind === 'cover'}>
                  <ProposalPreview proposal={proposal()} />
                </Show>
                <ProposalEvidence proposal={proposal()} />
                <ProposalDecision
                  proposal={proposal()}
                  pending={proposal().publication?.state === 'pending'}
                  legacyQueued={props.legacyQueued &&
                    proposal().publication === null}
                  refreshing={proposal().publication !== null &&
                    (detail.state.busy || !!detail.state.error)}
                  decided={(receipt, accepted) => {
                    props.decided(receipt, accepted);
                    if (receipt.id === props.id) {
                      void detail.refresh();
                    }
                  }}
                />
              </section>
            }
          >
            <Show
              when={movesFiles(proposal())}
              fallback={<TagFixPanel id={props.id} />}
            >
              <NamesPanel id={props.id} />
            </Show>
          </Show>
        )}
      </Show>
    </>
  );
}

export function ProposalsView(props: { id?: string }) {
  const app = useApp();
  // Older servers can't distinguish terminal failure from waiting; preserve
  // their existing receipt-based behavior, but never use it for durable status.
  const [legacyQueuedId, setLegacyQueuedId] = createSignal<string>();
  function follow(receipt: Proposal, accepted: boolean) {
    if (
      accepted && receipt.kind === 'lyrics' && receipt.state === 'open' &&
      receipt.publication === null
    ) {
      setLegacyQueuedId(receipt.id);
    }
    if (receipt.id !== props.id) {
      app.navigate(proposalDetailRoute(app.route(), receipt.id));
    }
  }
  return (
    <Show when={props.id} keyed fallback={<ProposalList />}>
      {(id) => (
        <ProposalDetail
          id={id}
          legacyQueued={legacyQueuedId() === id}
          decided={follow}
        />
      )}
    </Show>
  );
}
