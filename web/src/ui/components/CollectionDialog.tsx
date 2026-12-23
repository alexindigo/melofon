import type { JSX } from '@solidjs/web';
import { createSignal, onCleanup, Show } from 'solid-js';
import {
  ApiError,
  originGuidance,
  StaleEditError,
} from '../../protocol/errors.ts';
import { useApp } from '../context.ts';
import { Button } from '../primitives/Button.tsx';
import { Dialog } from '../primitives/Dialog.tsx';

export function CollectionDialog(props: {
  title: string;
  opener: HTMLElement | null;
  action: string;
  children: JSX.Element;
  save(fields: FormData, signal: AbortSignal): Promise<void>;
  dismiss(): void;
  saved?(): void;
}) {
  const app = useApp();
  const [busy, setBusy] = createSignal(false);
  // The close and route guards run synchronously in the save continuation.
  // Do not read the deferred presentation signal to authorize either action.
  let dirty = false;
  let saving = false;
  let stale = false;
  const [staleDraft, setStaleDraft] = createSignal(false);
  const [error, setError] = createSignal('');
  const request = new AbortController();
  onCleanup(() => request.abort());
  onCleanup(app.guardNavigation(() => dirty || saving));

  async function submit(
    event: SubmitEvent & { currentTarget: HTMLFormElement },
    close: () => void,
  ) {
    event.preventDefault();
    if (saving || stale) return;
    saving = true;
    setBusy(true);
    setError('');
    try {
      await props.save(new FormData(event.currentTarget), request.signal);
      if (request.signal.aborted) return;
      dirty = false;
      saving = false;
      setBusy(false);
      close();
      props.saved?.();
    } catch (error) {
      if (!request.signal.aborted) {
        if (error instanceof StaleEditError) {
          stale = true;
          setStaleDraft(true);
          setError(
            `${error.message} Close and reopen this dialog to review the updated item before trying again.`,
          );
        } else {
          setError(
            originGuidance(error) ??
              (error instanceof Error && !(error instanceof ApiError)
                ? error.message
                : 'Could not save changes. Try again.'),
          );
        }
      }
    } finally {
      saving = false;
      if (!request.signal.aborted) setBusy(false);
    }
  }

  return (
    <Dialog
      title={props.title}
      opener={props.opener}
      onDismiss={props.dismiss}
      beforeClose={() =>
        !saving && (!dirty || confirm('Discard your changes?'))}
    >
      {(close) => (
        <form
          class='collection-form'
          onInput={() => {
            dirty = true;
          }}
          onSubmit={(event) => void submit(event, close)}
        >
          <fieldset disabled={busy()}>
            {props.children}
          </fieldset>
          <Show when={error()}>
            {(message) => <p class='auth-error' role='alert'>{message()}</p>}
          </Show>
          <div class='collection-actions'>
            <Button onClick={close} disabled={busy()}>Cancel</Button>
            <Button
              variant='primary'
              type='submit'
              disabled={busy() || staleDraft()}
            >
              {busy() ? 'Working...' : props.action}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
