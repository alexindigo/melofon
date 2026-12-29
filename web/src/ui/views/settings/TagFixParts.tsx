import { createMemo, For, Show } from 'solid-js';
import type { Proposal } from '../../../client/admin-proposals.ts';
import {
  proposalFieldChecked,
  proposalFields,
  proposalSongHeading,
  tagFixCanApply,
  tagFixCanDecide,
  tagFixChoiceLocked,
  tagFixState,
  type TagTextPart,
} from '../../../client/proposal-fields.ts';
import type { createProposalReview } from '../../../client/proposal-review.ts';
import { RouteLink } from '../../components/LibraryParts.tsx';
import { Button } from '../../primitives/Button.tsx';
import { Icon } from '../../primitives/Icon.tsx';
import { SettingsError } from './SettingsParts.tsx';

type Review = ReturnType<typeof createProposalReview>;

function TagValue(props: { parts: TagTextPart[]; before: boolean }) {
  return (
    <span class='tag-fix-value'>
      <Show when={props.parts.length} fallback='(empty)'>
        <For each={props.parts}>
          {(part) => (
            <Show when={part.changed} fallback={part.text}>
              <Show when={props.before} fallback={<ins>{part.text}</ins>}>
                <del>{part.text}</del>
              </Show>
            </Show>
          )}
        </For>
      </Show>
    </span>
  );
}

export function TagFixFields(props: { proposal: Proposal; review?: Review }) {
  const fields = createMemo(() => proposalFields(props.proposal));
  const expanded = () => props.review?.fieldsExpanded(props.proposal.id);
  return (
    <div class='tag-fix-fields'>
      <For each={fields()} keyed={(field) => field.field}>
        {(field) => (
          <div class='tag-fix-field'>
            <Show
              when={expanded() && props.review}
              fallback={
                <strong class='tag-fix-field-name'>{field().label}</strong>
              }
            >
              {(review) => (
                <label class='settings-action-row tag-fix-field-name'>
                  <input
                    type='checkbox'
                    aria-label={`Apply ${field().label}`}
                    checked={proposalFieldChecked(
                      props.proposal,
                      field().field,
                      review().excludedFields(props.proposal.id),
                    )}
                    disabled={review().state.busy ||
                      tagFixChoiceLocked(props.proposal)}
                    onChange={(event) =>
                      review().selectField(
                        props.proposal.id,
                        field().field,
                        event.currentTarget.checked,
                      )}
                  />
                  <strong>{field().label}</strong>
                </label>
              )}
            </Show>
            <div class='tag-fix-before'>
              <span class='visually-hidden'>Before</span>
              <For each={field().values}>
                {(value) => <TagValue parts={value.before} before />}
              </For>
            </div>
            <span class='tag-fix-arrow'>
              <Icon name='back' />
            </span>
            <div class='tag-fix-after'>
              <span class='visually-hidden'>After</span>
              <For each={field().values}>
                {(value) => <TagValue parts={value.after} before={false} />}
              </For>
            </div>
            <div class='settings-secondary tag-fix-reason'>
              <span>{field().reason}</span>
              <Show when={field().selection}>
                <span class='tag-fix-note'>{field().selection}</span>
              </Show>
            </div>
          </div>
        )}
      </For>
    </div>
  );
}

export function TagFixHeading(
  props: {
    id: string;
    review: Review;
    heading?(element: HTMLHeadingElement): void;
  },
) {
  const row = () => props.review.read.data!.rows[props.id];
  const heading = createMemo(() =>
    proposalSongHeading(row().proposal, row().song)
  );
  return (
    <div class='tag-fix-song'>
      <h3 tabindex={-1} ref={props.heading}>
        <Show
          when={heading().albumId}
          fallback={heading().title}
        >
          {(albumId) => (
            <RouteLink
              route={{ section: 'library', view: 'albums', id: albumId() }}
              title={heading().label}
            >
              {heading().title}
            </RouteLink>
          )}
        </Show>
      </h3>
      <p class='settings-secondary'>{heading().context}</p>
    </div>
  );
}

export function TagFixStatus(props: { id: string; review: Review }) {
  const row = () => props.review.read.data!.rows[props.id];
  const text = () =>
    row().unavailable
      ? 'Suggestion no longer available'
      : tagFixState(row().proposal);
  return (
    <div class='tag-fix-status'>
      <Show when={text()}>
        <p role='status'>{text()}</p>
      </Show>
      <SettingsError
        message={row().proposal.refusal?.message ??
          row().proposal.publication?.error?.message ?? undefined}
      />
      <SettingsError message={props.review.state.errors[props.id]} />
    </div>
  );
}

export function TagFixActions(
  props: { id: string; review: Review; showFieldToggle?: boolean },
) {
  const proposal = () => props.review.read.data!.rows[props.id].proposal;
  const failed = () => proposal().publication?.state === 'failed';
  const disabled = () =>
    props.review.state.busy || props.review.read.busy ||
    !!props.review.read.error || props.review.readOnlyFor(props.id);
  return (
    <Show when={!props.review.read.data!.rows[props.id].unavailable}>
      <div class='settings-action-row tag-fix-actions'>
        <Show
          when={props.showFieldToggle !== false &&
            tagFixCanApply(proposal()) &&
            proposalFields(proposal()).length > 1}
        >
          <Button
            class='tag-fix-choose'
            aria-expanded={props.review.fieldsExpanded(props.id)
              ? 'true'
              : 'false'}
            disabled={props.review.state.busy}
            onClick={() => props.review.toggleFields(props.id)}
          >
            Choose fields
          </Button>
        </Show>
        <Show when={props.review.enabled() && tagFixCanApply(proposal())}>
          <Button
            variant='primary'
            disabled={disabled() ||
              !props.review.selectedFields(proposal()).length}
            onClick={() => void props.review.run('accept', [props.id], true)}
          >
            {failed() ? 'Try again' : 'Apply'}
          </Button>
        </Show>
        <Show when={tagFixCanDecide(proposal())}>
          <Button
            disabled={props.review.state.busy || props.review.read.busy ||
              !!props.review.read.error}
            onClick={() => void props.review.run('reject', [props.id])}
          >
            Dismiss
          </Button>
        </Show>
        <Show when={props.review.enabled() && proposal().state === 'accepted'}>
          <Button
            disabled={disabled() || proposal().publication?.state === 'pending'}
            onClick={() => void props.review.run('revert', [props.id])}
          >
            {failed() ? 'Try again (Undo)' : 'Undo'}
          </Button>
        </Show>
      </div>
    </Show>
  );
}
