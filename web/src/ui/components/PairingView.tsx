import { createSignal, Show } from 'solid-js';
import { playerMessage } from '../../client/library-display.ts';
import {
  acceptsPin,
  pairingInProgress,
  pairingProgress,
  validPin,
} from '../../client/speakers.ts';
import { useApp } from '../context.ts';
import { Button } from '../primitives/Button.tsx';

/** Swaps into the speaker manager's existing native dialog. */
export function PairingView() {
  const { speakers } = useApp();
  const [pin, setPin] = createSignal('');
  const speaker = () => speakers.state.pairingSpeaker;
  const pairing = () => speaker()?.airplay?.pairing;
  const busy = () => speakers.state.pairingBusy;
  const checking = () => speakers.state.checkingPairing;
  const challenge = () => acceptsPin(speaker() ?? undefined);
  const canStart = () =>
    !!speaker()?.airplay && !busy() && !checking() &&
    !challenge() && !pairingInProgress(pairing());

  function send(): void {
    const value = pin();
    if (!validPin(value)) return;
    setPin('');
    void speakers.submitPin(value);
  }

  return (
    <div class='manager-flow'>
      <p role='status'>
        {checking()
          ? 'Checking speaker...'
          : speaker()
          ? pairingProgress(speaker()!)
          : 'Speaker not available.'}
      </p>
      <Show when={busy() || challenge() || pairingInProgress(pairing())}>
        <p>
          Closing this dialog does not stop pairing. Pairing continues until it
          completes or the server times out.
        </p>
      </Show>
      <Show when={challenge()}>
        <form
          class='manager-form'
          onSubmit={(event) => {
            event.preventDefault();
            send();
          }}
        >
          <label class='manager-field'>
            <span>4-digit PIN</span>
            <input
              name='pin'
              type='text'
              inputmode='numeric'
              maxlength={4}
              pattern='[0-9]{4}'
              autocomplete='off'
              value={pin()}
              onInput={(event) => setPin(event.currentTarget.value)}
              disabled={busy() || checking()}
              required
            />
          </label>
          <Button
            type='submit'
            variant='primary'
            disabled={busy() || checking() || !validPin(pin())}
          >
            Submit PIN
          </Button>
        </form>
      </Show>
      <Show when={canStart()}>
        <Button variant='primary' onClick={() => void speakers.startPairing()}>
          {pairing() ? 'Pair again' : 'Start pairing'}
        </Button>
      </Show>
      <Show when={speakers.state.pairingError}>
        {(error) => (
          <p class='manager-error' role='alert'>{playerMessage(error())}</p>
        )}
      </Show>
    </div>
  );
}
