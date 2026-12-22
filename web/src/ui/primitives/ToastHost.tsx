import { Show } from 'solid-js';
import { IconButton } from './Button.tsx';

export function ToastHost(
  props: { inline?: boolean; message: string | null; dismiss(): void },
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
