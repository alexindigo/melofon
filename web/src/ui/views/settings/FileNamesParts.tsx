import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { createAdminFileNames } from '../../../client/admin-file-names.ts';
import {
  accessText,
  albumNames,
  hasMoved,
  movesText,
  namesHeading,
  namesRows,
  namesState,
  needsAccess,
} from '../../../client/proposal-names.ts';
import { tagFixCanDecide } from '../../../client/proposal-fields.ts';
import type { createProposalReview } from '../../../client/proposal-review.ts';
import type { FileMoves } from '../../../protocol/admin.ts';
import { RouteLink } from '../../components/LibraryParts.tsx';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';
import { Icon } from '../../primitives/Icon.tsx';
import {
  SettingsError,
  SettingsReadStatus,
  useSettingsAction,
} from './SettingsParts.tsx';

type Review = ReturnType<typeof createProposalReview>;
type Moves = ReturnType<ReturnType<typeof createAdminFileNames>['moves']>;

/** One old name and its new one. */
export function PathRow(
  props: { old: string; new: string; look?: 'folder' | 'beside' },
) {
  return (
    <div class={['path-row', props.look && `path-${props.look}`]}>
      <span>
        <span class='visually-hidden'>Before</span>
        {props.old}
      </span>
      <span class='path-arrow'>
        <Icon name='back' />
      </span>
      <span>
        <span class='visually-hidden'>After</span>
        {props.new}
      </span>
    </div>
  );
}

function NamesList(props: { id: string; review: Review; open?: boolean }) {
  const [all, setAll] = createSignal(!!props.open);
  const rows = createMemo(() => {
    const { proposal } = props.review.read.data!.rows[props.id];
    const names = albumNames(proposal);
    return names && namesRows(names, all(), hasMoved(proposal));
  });
  return (
    <Show when={rows()}>
      {(rows) => (
        <>
          <div class='path-files'>
            <PathRow {...rows().folder} look='folder' />
            <For each={rows().files} keyed={(file) => file.old}>
              {(file) => (
                <PathRow
                  old={file().old}
                  new={file().new}
                  look={file().isLyrics ? 'beside' : undefined}
                />
              )}
            </For>
          </div>
          <Show when={rows().staying.length}>
            <div class='path-stay'>
              <h4>{rows().stayTitle}</h4>
              <ul class='settings-list'>
                <For each={rows().staying} keyed={(file) => file.name}>
                  {(file) => (
                    <li>
                      <span>{file().name}</span>
                      <span class='settings-secondary'>{file().reason}</span>
                    </li>
                  )}
                </For>
              </ul>
            </div>
          </Show>
          <For each={rows().stayNotes} keyed={(note) => note}>
            {(note) => <p class='settings-secondary'>{note()}</p>}
          </For>
          <Show when={rows().toggle}>
            {(label) => (
              <Button
                class='path-more'
                aria-expanded={all() ? 'true' : 'false'}
                onClick={() => setAll(!all())}
              >
                {label()}
              </Button>
            )}
          </Show>
        </>
      )}
    </Show>
  );
}

function NamesActions(props: { id: string; review: Review }) {
  const row = () => props.review.read.data!.rows[props.id];
  const proposal = () => row().proposal;
  const failed = () => proposal().publication?.state === 'failed';
  const disabled = () =>
    props.review.state.busy || props.review.read.busy ||
    !!props.review.read.error;
  const refused = () =>
    disabled() || props.review.accessMissing([props.id]).length > 0;
  return (
    <div class='settings-action-row tag-fix-actions'>
      <Show when={!row().unavailable && tagFixCanDecide(proposal())}>
        <Button
          variant='primary'
          disabled={refused()}
          onClick={() => void props.review.run('accept', [props.id])}
        >
          {failed() ? 'Try again' : 'Move files'}
        </Button>
        <Button
          disabled={disabled()}
          onClick={() => void props.review.run('reject', [props.id])}
        >
          Dismiss
        </Button>
      </Show>
      <Show
        when={!row().unavailable && proposal().state === 'accepted' &&
          proposal().publication?.state !== 'pending'}
      >
        <Button
          disabled={refused()}
          onClick={() => void props.review.run('revert', [props.id])}
        >
          {failed() ? 'Try again (Undo)' : 'Undo'}
        </Button>
      </Show>
    </div>
  );
}

/** A suggestion to move the files of one album, with everything it would do. */
export function NamesRow(
  props: {
    id: string;
    review: Review;
    moves: FileMoves | null;
    isSelectable: boolean;
    open?: boolean;
    heading?(element: HTMLHeadingElement): void;
  },
) {
  const row = () => props.review.read.data!.rows[props.id];
  const heading = createMemo(() => namesHeading(row().proposal));
  const status = () =>
    row().unavailable
      ? 'Suggestion no longer available'
      : namesState(row().proposal, props.moves);
  return (
    <>
      <div class='tag-fix-top'>
        <Show when={props.isSelectable} fallback={<span />}>
          <input
            type='checkbox'
            aria-label={`Select ${heading().title}`}
            checked={props.review.state.selected.includes(props.id)}
            disabled={!props.review.selectable().includes(props.id) &&
                !props.review.state.selected.includes(props.id) ||
              props.review.state.busy}
            onChange={(event) =>
              props.review.select(props.id, event.currentTarget.checked)}
          />
        </Show>
        <div class='tag-fix-song'>
          <h3 tabindex={-1} ref={props.heading}>
            <RouteLink
              route={{
                section: 'library',
                view: 'albums',
                id: row().proposal.entityId,
              }}
            >
              {heading().title}
            </RouteLink>
          </h3>
          <p class='settings-secondary'>{heading().about}</p>
        </div>
        <NamesActions id={props.id} review={props.review} />
      </div>
      <NamesList id={props.id} review={props.review} open={props.open} />
      <Show when={needsAccess(row().proposal)}>
        <div class='settings-notice'>
          <p>{accessText}</p>
          <label class='settings-action-row'>
            <input
              type='checkbox'
              checked={props.review.state.accessAllowed.includes(props.id)}
              disabled={props.review.state.busy}
              onChange={(event) =>
                props.review.allowAccess(
                  [props.id],
                  event.currentTarget.checked,
                )}
            />
            Move them anyway
          </label>
        </div>
      </Show>
      <div class='tag-fix-status'>
        <Show when={status()}>
          <p role='status' class='settings-secondary'>{status()}</p>
        </Show>
        <SettingsError
          message={row().proposal.publication?.error?.message}
        />
        <SettingsError message={props.review.state.errors[props.id]} />
      </div>
    </>
  );
}

/** How far many albums got, and the way to end it. */
export function MovesProgress(props: { moves: Moves }) {
  const app = useApp();
  const action = useSettingsAction();
  return (
    <>
      <SettingsReadStatus
        state={props.moves.state}
        retry={props.moves.refresh}
      />
      <Show when={movesText(props.moves.state.data)}>
        {(text) => (
          <div class='settings-notice path-progress'>
            <p role='status'>{text()}</p>
            <Button
              disabled={action.busy()}
              onClick={() =>
                void action.run(
                  () => app.adminFileNames.stop(),
                  () => void props.moves.refresh(),
                )}
            >
              Stop
            </Button>
          </div>
        )}
      </Show>
      <SettingsError message={action.error()} />
    </>
  );
}

/** The reads of the moves live as long as the view that shows them. */
export function useMoves(): Moves {
  const moves = useApp().adminFileNames.moves();
  onCleanup(moves.dispose);
  return moves;
}
