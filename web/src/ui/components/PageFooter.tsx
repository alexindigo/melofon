import { Show } from 'solid-js';
import type { CatalogPage } from '../../client/collection-reads.ts';
import { Button } from '../primitives/Button.tsx';

export function ResultsStatus(props: {
  busy: boolean;
  error: unknown;
  empty: boolean;
  label: string;
  retry(): void;
}) {
  return (
    <Show when={props.error || props.busy || props.empty}>
      <div class='results-status'>
        <Show when={props.error}>
          <p role='alert'>Could not load {props.label}.</p>
          <Button onClick={props.retry}>Try again</Button>
        </Show>
        <Show when={!props.error && props.busy}>
          <p role='status'>Loading {props.label}...</p>
        </Show>
        <Show when={!props.error && !props.busy && props.empty}>
          <p>No {props.label} found.</p>
        </Show>
      </div>
    </Show>
  );
}

export function PageFooter(props: {
  state: { data: CatalogPage<unknown> | null; busy: boolean; error: unknown };
  label: string;
  more(): void;
  retry(): void;
}) {
  return (
    <div class='page-footer'>
      <ResultsStatus
        busy={props.state.busy}
        error={props.state.error}
        empty={!props.state.data?.items.length}
        label={props.label}
        retry={props.retry}
      />
      <Show when={props.state.data}>
        {(data) => (
          <Show when={data().offset + data().items.length < data().total}>
            <Button onClick={props.more} disabled={props.state.busy}>
              Load more {props.label}
            </Button>
          </Show>
        )}
      </Show>
    </div>
  );
}
