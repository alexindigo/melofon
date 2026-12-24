import type { JSX } from '@solidjs/web';
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import { playerMessage } from '../../client/library-display.ts';
import {
  type AttachResult,
  isSpeaker,
  speakerRecovery,
} from '../../client/speakers.ts';
import type { ConnectionStrategy, SpeakerEntry } from '../../protocol/types.ts';
import { type Management, useApp } from '../context.ts';
import { Button } from '../primitives/Button.tsx';
import { ManagementDialog } from './ManagementDialog.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { Select } from '../primitives/Select.tsx';
import { PairingView } from './PairingView.tsx';

const strategies = [
  { value: 'melofon', label: 'Melofon' },
  { value: 'owntone', label: 'OwnTone' },
  { value: 'audiostation', label: 'Audio Station' },
] as const;

function SpeakerSettings(props: {
  entry: SpeakerEntry;
  playerId: string | null;
  highlighted: boolean;
  pair(id: string): void;
}) {
  const { speakers, players } = useApp();
  const id = () => props.entry.id;
  const speaker = () => isSpeaker(props.entry) ? props.entry : undefined;
  const name = () => speaker()?.name ?? id();
  const issue = () =>
    speakers.state.roomErrors[id()] ?? speaker()?.state.error ??
      speaker()?.state.preparation.error;
  const recovery = () => speakerRecovery(speaker());
  const owner = () => speaker()?.playerId;
  const attached = () => !!owner() && owner() === props.playerId;
  function playerName(id: string): string {
    return players.state.players.find((player) => player.id === id)?.name ??
      'another player';
  }
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const [password, setPassword] = createSignal('');
  const [transfer, setTransfer] = createSignal<AttachResult>();
  const [forget, setForget] = createSignal(false);
  let attachButton: HTMLButtonElement | undefined;
  let keepButton: HTMLButtonElement | undefined;
  let settings: HTMLDetailsElement | undefined;

  // A newly reported password challenge opens the disclosure. Snapshot
  // refreshes never reset the user's native open/closed state.
  createEffect(
    () => props.highlighted || recovery() === 'password',
    (reveal) => {
      if (reveal && settings) settings.open = true;
    },
  );

  async function run(
    action: () => Promise<void>,
    done?: () => void,
  ): Promise<void> {
    if (busy()) return;
    setError('');
    setBusy(true);
    try {
      await action();
    } catch (error) {
      setError(playerMessage(error));
    } finally {
      setBusy(false);
    }
    done?.();
  }

  function attach(confirmedOwner?: string | null): void {
    const player = props.playerId;
    if (!player) return;
    void run(async () => {
      const result = await speakers.attach(player, id(), confirmedOwner);
      setTransfer(result);
    }, () => {
      if (transfer()) keepButton?.focus({ preventScroll: true });
    });
  }

  function savePassword(event: SubmitEvent): void {
    event.preventDefault();
    const value = password();
    setPassword('');
    void run(() => speakers.setPassword(id(), value));
  }

  return (
    <li
      class={['managed-speaker', {
        'has-room-issue': props.highlighted || !!issue(),
      }]}
    >
      <div class='managed-speaker-heading'>
        <Icon name='airplay' />
        <div class='managed-speaker-name'>
          <strong class='line-label' title={name()}>{name()}</strong>
          <Show when={owner() && !attached()}>
            <span class='line-label'>On {playerName(owner()!)}</span>
          </Show>
        </div>
        <Show
          when={!props.entry.isIgnored}
          fallback={
            <Button
              disabled={busy()}
              onClick={() =>
                void run(() => speakers.speakerAction(id(), 'unignore'))}
            >
              Unignore
            </Button>
          }
        >
          <Show
            when={!attached()}
            fallback={
              <Button
                disabled={busy()}
                onClick={() =>
                  void run(() => speakers.detach(props.playerId!, id()))}
              >
                Detach
              </Button>
            }
          >
            <button
              ref={attachButton}
              type='button'
              class='secondary-action'
              disabled={busy() || !props.playerId}
              onClick={() => attach()}
            >
              Attach
            </button>
          </Show>
        </Show>
      </div>
      <Show when={transfer()}>
        {(confirmation) => (
          <div class='manager-confirm'>
            <Show
              when={confirmation().transferFrom}
              fallback={
                <p>
                  {name()} is no longer on another player. Attach it to{' '}
                  {playerName(props.playerId!)}?
                </p>
              }
            >
              {(from) => (
                <p>
                  Move {name()} from {playerName(from())} to{' '}
                  {playerName(props.playerId!)}? It will stop playing in the
                  other player.
                </p>
              )}
            </Show>
            <div class='manager-actions'>
              <button
                ref={keepButton}
                type='button'
                class='secondary-action'
                disabled={busy()}
                onClick={() => {
                  setTransfer(undefined);
                  attachButton?.focus({ preventScroll: true });
                }}
              >
                {confirmation().transferFrom ? 'Keep there' : 'Keep unassigned'}
              </button>
              <Button
                variant='primary'
                disabled={busy()}
                onClick={() => attach(confirmation().transferFrom)}
              >
                {confirmation().transferFrom
                  ? 'Move speaker'
                  : 'Attach speaker'}
              </Button>
            </div>
          </div>
        )}
      </Show>
      <Show when={error() || issue()?.message}>
        {(message) => <p class='manager-error' role='alert'>{message()}</p>}
      </Show>
      <Show when={speaker() && !props.entry.isIgnored}>
        <div class='manager-actions'>
          <Show when={recovery() === 'retry' && issue()}>
            <Button
              disabled={busy()}
              onClick={() =>
                void run(() => speakers.speakerAction(id(), 'retry'))}
            >
              Retry
            </Button>
          </Show>
          <Show when={recovery() === 'pin'}>
            <Button disabled={busy()} onClick={() => props.pair(id())}>
              Pair speaker
            </Button>
          </Show>
        </div>
        <details ref={settings} class='manager-flow'>
          <summary>Speaker settings</summary>
          <Show when={speaker()?.airplay}>
            {(airplay) => (
              <div class='manager-flow'>
                <span class='line-label'>Connection strategy</span>
                <Select<ConnectionStrategy>
                  label='Connection strategy'
                  options={strategies}
                  value={airplay().connectionStrategy}
                  disabled={busy()}
                  onChange={(value) =>
                    void run(() => speakers.setStrategy(id(), value))}
                />
                <div class='manager-actions'>
                  <Show when={recovery() !== 'pin'}>
                    <Button disabled={busy()} onClick={() => props.pair(id())}>
                      Pair speaker
                    </Button>
                  </Show>
                  <Show when={recovery() === 'retry' && !issue()}>
                    <Button
                      disabled={busy()}
                      onClick={() =>
                        void run(() => speakers.speakerAction(id(), 'retry'))}
                    >
                      Retry connection
                    </Button>
                  </Show>
                </div>
                <form class='manager-form' onSubmit={savePassword}>
                  <label class='manager-field'>
                    <span>Receiver password</span>
                    <input
                      type='password'
                      name='receiver-password'
                      autocomplete='new-password'
                      value={password()}
                      onInput={(e) => setPassword(e.currentTarget.value)}
                    />
                  </label>
                  <p>
                    Saved passwords are never shown. Saving an empty password is
                    different from clearing it.
                  </p>
                  <div class='manager-actions'>
                    <Button type='submit' disabled={busy()}>
                      Save password
                    </Button>
                    <Button
                      disabled={busy()}
                      onClick={() =>
                        void run(() => speakers.setPassword(id(), null))}
                    >
                      Clear password
                    </Button>
                  </div>
                </form>
              </div>
            )}
          </Show>
          <div class='manager-actions'>
            <Show
              when={!speaker()?.isAdopted}
              fallback={
                <Button
                  class='manager-danger'
                  disabled={busy()}
                  onClick={() => setForget(true)}
                >
                  Forget speaker...
                </Button>
              }
            >
              <Button
                disabled={busy()}
                onClick={() =>
                  void run(() => speakers.speakerAction(id(), 'adopt'))}
              >
                Adopt
              </Button>
              <Show when={!owner()}>
                <Button
                  disabled={busy()}
                  onClick={() =>
                    void run(() => speakers.speakerAction(id(), 'ignore'))}
                >
                  Ignore
                </Button>
              </Show>
            </Show>
          </div>
          <Show when={forget() && speaker()?.isAdopted}>
            <div class='manager-confirm'>
              <p>
                Forget{' '}
                {name()}? This detaches it and removes its saved settings and
                credentials.
              </p>
              <div class='manager-actions'>
                <Button disabled={busy()} onClick={() => setForget(false)}>
                  Keep speaker
                </Button>
                <Button
                  class='manager-danger'
                  disabled={busy()}
                  onClick={() =>
                    void run(async () => {
                      await speakers.speakerAction(id(), 'forget');
                      if (!speakers.state.roomErrors[id()]) setForget(false);
                    })}
                >
                  Forget speaker
                </Button>
              </div>
            </div>
          </Show>
        </details>
      </Show>
    </li>
  );
}

function SpeakerSection(props: {
  title: string;
  ids: readonly string[];
  empty?: string;
  children(id: string): JSX.Element;
}) {
  return (
    <section class='manager-section'>
      <h3>{props.title}</h3>
      <ul class='managed-speakers'>
        <For each={props.ids} fallback={<li>{props.empty}</li>}>
          {props.children}
        </For>
      </ul>
    </section>
  );
}

export function SpeakerManagerDialog(
  props: { request: Extract<Management, { kind: 'speakers' }> },
) {
  const { speakers, players, showManagement } = useApp();
  const [pairing, setPairing] = createSignal(false);
  const [address, setAddress] = createSignal('');
  const [adding, setAdding] = createSignal(false);
  const [addError, setAddError] = createSignal('');
  const selected = () => players.state.selectedId;
  const entries = () => speakers.state.entries;
  const attached = () =>
    entries().filter((entry) =>
      !entry.isIgnored && isSpeaker(entry) && !!selected() &&
      entry.playerId === selected()
    );
  const available = () =>
    entries().filter((entry) =>
      !entry.isIgnored && isSpeaker(entry) &&
      (!selected() || entry.playerId !== selected())
    );
  const ignored = () => entries().filter((entry) => entry.isIgnored);

  function pair(id: string): void {
    void speakers.showPairing(id);
    setPairing(true);
  }
  function row(id: string): JSX.Element {
    const entry = () => entries().find((item) => item.id === id);
    return (
      <Show when={entry()}>
        {(entry) => (
          <SpeakerSettings
            entry={entry()}
            playerId={selected()}
            highlighted={props.request.speakerId === id}
            pair={pair}
          />
        )}
      </Show>
    );
  }
  async function add(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const value = address().trim();
    if (!value || adding()) return;
    setAdding(true);
    setAddError('');
    try {
      await speakers.add(value);
      setAddress('');
    } catch (error) {
      setAddError(playerMessage(error));
    } finally {
      setAdding(false);
    }
  }

  onCleanup(speakers.closePairing);
  return (
    <ManagementDialog
      title={pairing() ? 'Speaker pairing' : 'Manage AirPlay speakers'}
      opener={props.request.opener}
      onDismiss={() => showManagement(null)}
    >
      {() => (
        <Show
          when={pairing()}
          fallback={
            <div class='manager-flow'>
              <Show when={props.request.needsSpeaker}>
                <p role='status'>
                  This player has no output. Attach a speaker, then try playback
                  again.
                </p>
              </Show>
              <Show when={speakers.state.error}>
                {(error) => (
                  <div class='manager-flow'>
                    <p class='manager-error' role='alert'>
                      {playerMessage(error())}
                    </p>
                    <Button onClick={() => void speakers.refresh()}>
                      Retry speakers
                    </Button>
                  </div>
                )}
              </Show>
              <SpeakerSection
                title={`Attached to ${
                  players.state.players.find((player) =>
                    player.id === selected()
                  )?.name ?? 'this player'
                }`}
                ids={attached().map((entry) => entry.id)}
                empty='No speakers attached.'
              >
                {row}
              </SpeakerSection>
              <SpeakerSection
                title='Available speakers'
                ids={available().map((entry) => entry.id)}
                empty={speakers.state.loading
                  ? 'Looking for speakers...'
                  : 'No other speakers available.'}
              >
                {row}
              </SpeakerSection>
              <Show when={ignored().length > 0}>
                <SpeakerSection
                  title='Ignored speakers'
                  ids={ignored().map((entry) => entry.id)}
                >
                  {row}
                </SpeakerSection>
              </Show>
              <form
                class='manager-form manager-section'
                onSubmit={(e) => void add(e)}
              >
                <h3>Add a speaker</h3>
                <label class='manager-field'>
                  <span>IP address or hostname</span>
                  <input
                    name='speaker-address'
                    autocomplete='off'
                    autocapitalize='off'
                    spellcheck={false}
                    value={address()}
                    onInput={(e) => setAddress(e.currentTarget.value)}
                    required
                    disabled={adding()}
                  />
                </label>
                <Show when={addError()}>
                  <p class='manager-error' role='alert'>{addError()}</p>
                </Show>
                <Button
                  type='submit'
                  variant='primary'
                  disabled={adding() || !address().trim()}
                >
                  Add speaker
                </Button>
              </form>
            </div>
          }
        >
          <PairingView onCancelled={() => showManagement(null)} />
        </Show>
      )}
    </ManagementDialog>
  );
}
