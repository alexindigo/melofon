import { createSignal, onCleanup, Show } from 'solid-js';
import { ApiError } from '../../../protocol/errors.ts';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';

export function settingsError(error: unknown): string {
  return error instanceof ApiError
    ? error.message
    : 'Request failed. Try again.';
}

export function settingsDate(ms: number | null): string {
  return ms === null ? 'Never' : new Date(ms).toLocaleString();
}

export function useSettingsAction(message = settingsError) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  let active = true;
  onCleanup(() => active = false);
  async function run<T>(
    write: () => T | Promise<T>,
    done?: (result: T) => void,
  ) {
    if (busy()) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await write();
      if (active) done?.(result);
    } catch (cause) {
      if (active) setError(message(cause));
    } finally {
      if (active) setBusy(false);
    }
  }
  return { busy, error, run };
}

export function guardSettingsForm(dirty: () => boolean): void {
  onCleanup(useApp().guardNavigation(dirty));
}

export function SettingsError(props: { message: string | undefined }) {
  return (
    <Show when={props.message}>
      {(message) => <p class='settings-error' role='alert'>{message()}</p>}
    </Show>
  );
}

export function SettingsReadStatus(props: {
  state: { error: unknown; busy: boolean; data: unknown };
  retry(): void;
}) {
  return (
    <>
      <Show when={props.state.error}>
        <div class='settings-action-row'>
          <SettingsError message={settingsError(props.state.error)} />
          <Button onClick={props.retry}>Retry</Button>
        </div>
      </Show>
      <Show when={props.state.busy && props.state.data === null}>
        <p role='status'>Loading...</p>
      </Show>
    </>
  );
}
