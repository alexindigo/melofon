import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import {
  type Proposal,
  proposalKind,
  proposalLyrics,
} from '../../../client/admin-proposals.ts';
import { absoluteHttpUrl } from '../../../protocol/urls.ts';
import { RouteLink } from '../../components/LibraryParts.tsx';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';
import {
  settingsDate,
  SettingsError,
  SettingsReadStatus,
  useSettingsAction,
} from './SettingsParts.tsx';

const route = { section: 'settings', view: 'proposals' } as const;

function ProposalPage(
  props: { offset: number; openOnly: boolean; go(offset: number): void },
) {
  const list = useApp().adminProposals.list(props.offset, props.openOnly);
  onCleanup(list.dispose);
  return (
    <>
      <SettingsReadStatus state={list.state} retry={list.refresh} />
      <Show when={list.state.data}>
        {(page) => (
          <>
            <ul class='settings-list settings-library-list'>
              <For
                each={page().proposals}
                fallback={<li>No matching proposals.</li>}
              >
                {(proposal) => (
                  <li>
                    <h3>
                      <RouteLink route={{ ...route, id: proposal.id }}>
                        {proposalKind(proposal)}
                      </RouteLink>
                    </h3>
                    <p>{proposal.origin}</p>
                    <p class='settings-secondary'>
                      {proposal.source} / {proposal.state} /{' '}
                      {settingsDate(proposal.foundAtMs)}
                    </p>
                  </li>
                )}
              </For>
            </ul>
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

function ProposalList() {
  const [page, setPage] = createSignal({ offset: 0, openOnly: true });
  return (
    <section class='settings-card' aria-label='Lookup proposals'>
      <h2>Lookup proposals</h2>
      <p>
        Review artwork, metadata, and lyrics proposed by providers or found in
        your library.
      </p>
      <label class='settings-action-row'>
        <input
          type='checkbox'
          checked={!page().openOnly}
          onChange={(event) =>
            setPage({ offset: 0, openOnly: !event.currentTarget.checked })}
        />
        Include decided proposals
      </label>
      <Show when={page()} keyed>
        {(page) => (
          <ProposalPage
            {...page}
            go={(offset) => setPage({ ...page, offset })}
          />
        )}
      </Show>
    </section>
  );
}

function ProposalDecision(props: {
  proposal: Proposal;
  queued: boolean;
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
          disabled={action.busy() || props.proposal.state !== 'open' ||
            props.queued}
        >
          <legend>Lyrics variants</legend>
          <For each={variants()}>
            {(variant) => (
              <div class='proposal-variant'>
                <label class='settings-action-row'>
                  <input
                    type='checkbox'
                    checked={!excluded().includes(variant.index)}
                    onChange={(event) => {
                      setExcluded((current) =>
                        event.currentTarget.checked
                          ? current.filter((index) => index !== variant.index)
                          : [...current, variant.index]
                      );
                    }}
                  />
                  {variant.language} / {variant.kind} /{' '}
                  {variant.synced ? 'Synced' : 'Plain text'}
                </label>
                <p>{variant.text}</p>
              </div>
            )}
          </For>
        </fieldset>
      </Show>
      <Show when={props.proposal.state === 'open' && !props.queued}>
        <div class='settings-action-row'>
          <Button
            variant='primary'
            disabled={action.busy() ||
              (props.proposal.kind === 'lyrics' && !selected().length)}
            onClick={() => decide('accept')}
          >
            Accept proposal
          </Button>
          <Button
            class='settings-danger'
            disabled={action.busy()}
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
    queued: boolean;
    decided(proposal: Proposal, accepted: boolean): void;
  },
) {
  const detail = useApp().adminProposals.detail(props.id);
  onCleanup(detail.dispose);
  return (
    <>
      <RouteLink class='settings-back' route={route}>All proposals</RouteLink>
      <SettingsReadStatus state={detail.state} retry={detail.refresh} />
      <Show when={detail.state.data}>
        {(proposal) => (
          <section class='settings-card' aria-label='Proposal details'>
            <h2>{proposalKind(proposal())}</h2>
            <p role='status'>
              State: {props.queued && proposal().state === 'open'
                ? 'Open (publication queued)'
                : proposal().state}
            </p>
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
              queued={props.queued}
              decided={(receipt, accepted) => {
                props.decided(receipt, accepted);
                if (receipt.id === props.id) {
                  void detail.refresh();
                }
              }}
            />
          </section>
        )}
      </Show>
    </>
  );
}

export function ProposalsView(props: { id?: string }) {
  const app = useApp();
  const [queuedId, setQueuedId] = createSignal<string>();
  function follow(receipt: Proposal, accepted: boolean) {
    if (accepted && receipt.kind === 'lyrics' && receipt.state === 'open') {
      setQueuedId(receipt.id);
    }
    if (receipt.id !== props.id) app.navigate({ ...route, id: receipt.id });
  }
  return (
    <Show when={props.id} keyed fallback={<ProposalList />}>
      {(id) => (
        <ProposalDetail id={id} queued={queuedId() === id} decided={follow} />
      )}
    </Show>
  );
}
