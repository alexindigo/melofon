import { createSignal } from 'solid-js';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';
import {
  guardSettingsForm,
  SettingsError,
  useSettingsAction,
} from './SettingsParts.tsx';

export function PasswordView() {
  const { session } = useApp();
  const action = useSettingsAction();
  const [dirty, setDirty] = createSignal(false);
  const [mismatch, setMismatch] = createSignal(false);
  guardSettingsForm(dirty);
  function input(event: InputEvent & { currentTarget: HTMLFormElement }): void {
    setDirty([...new FormData(event.currentTarget).values()].some(Boolean));
    setMismatch(false);
  }
  function save(event: SubmitEvent & { currentTarget: HTMLFormElement }): void {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const next = String(data.get('new') ?? '');
    const differs = next !== data.get('confirm');
    setMismatch(differs);
    if (!differs) {
      void action.run(() =>
        session.changePassword(String(data.get('current') ?? ''), next)
      );
    }
  }
  return (
    <section class='settings-card' aria-label='Change password'>
      <h2>Change password</h2>
      <p class='settings-secondary'>
        Changing your password signs you out on all devices.
      </p>
      <form
        class='settings-form'
        aria-label='Change password'
        onInput={input}
        onSubmit={save}
      >
        <fieldset disabled={action.busy() || session.state.isSigningOut}>
          <label>
            Current password{' '}
            <input
              type='password'
              name='current'
              autocomplete='current-password'
              required
            />
          </label>
          <label>
            New password{' '}
            <input
              type='password'
              name='new'
              autocomplete='new-password'
              required
            />
          </label>
          <label>
            Confirm new password{' '}
            <input
              type='password'
              name='confirm'
              autocomplete='new-password'
              required
            />
          </label>
          <div class='settings-action-row'>
            <Button type='submit' variant='primary'>Change password</Button>
          </div>
        </fieldset>
        <SettingsError
          message={mismatch()
            ? 'The new passwords do not match.'
            : action.error()}
        />
      </form>
    </section>
  );
}
