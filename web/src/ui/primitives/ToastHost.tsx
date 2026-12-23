import { Show } from 'solid-js';
import { Button, IconButton } from './Button.tsx';

export function ToastHost(
  props: {
    inline?: boolean;
    message: string | null;
    retry?(): void;
    dismiss(): void;
  },
) {
  return (
    <div
      class={['toast-host', { 'toast-host--inline': props.inline }]}
      aria-live='polite'
      aria-atomic='true'
    >
      <Show when={props.message}>
        <div class='surface toast'>
          <span>{props.message}</span>
          <Show when={props.retry}>
            {(retry) => <Button onClick={() => retry()()}>Retry</Button>}
          </Show>
          <IconButton
            icon='close'
            label='Dismiss notice'
            onClick={props.dismiss}
          />
        </div>
      </Show>
    </div>
  );
}
