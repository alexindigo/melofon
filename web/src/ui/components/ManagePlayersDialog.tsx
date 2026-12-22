import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  Show,
} from 'solid-js';
import { playerMessage } from '../../client/library-display.ts';
import {
  crossfadeFromField,
  type PlayerOptions,
} from '../../client/players.ts';
import type { PlayerDetails } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { Button } from '../primitives/Button.tsx';
import { ManagementDialog } from './ManagementDialog.tsx';
import { Select } from '../primitives/Select.tsx';

type Draft = { name?: string; seconds?: string; consume?: boolean };

function PlayerSettings(props: {
  player: PlayerDetails;
  busy: boolean;
  draft: Draft;
  edit(changes: Draft): void;
  save(changes: PlayerOptions): void;
  remove(): void;
  makeDefault(): void;
}) {
  const [deleting, setDeleting] = createSignal(false);
  const name = () => props.draft.name ?? props.player.name;
  const seconds = () =>
    props.draft.seconds ?? String(props.player.crossfadeMs / 1000);
  const consume = () => props.draft.consume ?? props.player.isConsumeEnabled;
  const ms = () => crossfadeFromField(seconds());
  const canSave = () =>
    !props.busy && !!name().trim() && ms() !== undefined &&
    (name().trim() !== props.player.name || ms() !== props.player.crossfadeMs ||
      consume() !== props.player.isConsumeEnabled);

  function save(event: SubmitEvent): void {
    event.preventDefault();
    if (!canSave()) return;
    const changes: PlayerOptions = {};
    if (name().trim() !== props.player.name) changes.name = name().trim();
    if (ms() !== props.player.crossfadeMs) changes.crossfadeMs = ms();
    if (consume() !== props.player.isConsumeEnabled) {
      changes.isConsumeEnabled = consume();
    }
    props.save(changes);
  }

  return (
    <section class='manager-section manager-flow'>
      <h3>Player settings</h3>
      <form class='manager-form' onSubmit={save}>
        <label class='manager-field'>
          <span>Player name</span>
          <input
            name='player-name'
            value={name()}
            onInput={(e) => props.edit({ name: e.currentTarget.value })}
            required
            disabled={props.busy}
          />
        </label>
        <label class='manager-field'>
          <span>Crossfade (seconds)</span>
          <input
            name='crossfade'
            class='tnum'
            type='number'
            min={0}
            max={13}
            step={0.001}
            value={seconds()}
            onInput={(e) => props.edit({ seconds: e.currentTarget.value })}
            required
            disabled={props.busy}
          />
        </label>
        <label class='manager-check'>
          <input
            type='checkbox'
            checked={consume()}
            onChange={(e) => props.edit({ consume: e.currentTarget.checked })}
            disabled={props.busy}
          />
          <span class='line-label'>Remove played entries (consume)</span>
        </label>
        <Button type='submit' variant='primary' disabled={!canSave()}>
          Save changes
        </Button>
      </form>
      <Show when={!props.player.isDefault} fallback={<p>Default player</p>}>
        <div class='manager-actions'>
          <Button disabled={props.busy} onClick={props.makeDefault}>
            Set as default
          </Button>
          <Button
            disabled={props.busy}
            class='manager-danger'
            onClick={() => setDeleting(true)}
          >
            Delete player...
          </Button>
        </div>
      </Show>
      <Show when={deleting() && !props.player.isDefault}>
        <div class='manager-confirm'>
          <p>
            Delete{' '}
            {props.player.name}? This removes its queue and detaches its
            speakers.
          </p>
          <div class='manager-actions'>
            <Button disabled={props.busy} onClick={() => setDeleting(false)}>
              Keep player
            </Button>
            <Button
              disabled={props.busy}
              class='manager-danger'
              onClick={props.remove}
            >
              Delete player
            </Button>
          </div>
        </div>
      </Show>
    </section>
  );
}

export function ManagePlayersDialog(props: { opener: HTMLElement | null }) {
  const { players, showManagement } = useApp();
  // A new target gets a new draft and setter, even when the switch comes
  // from the server. A late save can only clear the draft it submitted.
  const draftScope = createMemo(() =>
    players.state.managedId ? createSignal<Draft>({}) : null
  );
  const [name, setName] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const managed = () => players.state.managed;
  function dirty(): boolean {
    const player = managed();
    const draft = draftScope()?.[0]();
    return !!player && !!draft && (
      (draft.name !== undefined && draft.name.trim() !== player.name) ||
      (draft.seconds !== undefined &&
        crossfadeFromField(draft.seconds) !== player.crossfadeMs) ||
      (draft.consume !== undefined && draft.consume !== player.isConsumeEnabled)
    );
  }
  let active = true;
  createEffect(() => true, () => {
    const id = players.state.selectedId;
    if (id) void players.showManaged(id);
  });
  onCleanup(() => {
    active = false;
    players.closeManaged();
  });

  async function run(
    action: () => Promise<void>,
    done?: () => void,
  ): Promise<void> {
    if (busy()) return;
    setBusy(true);
    setError('');
    try {
      await action();
      if (active) done?.();
    } catch (error) {
      if (active) setError(playerMessage(error));
    } finally {
      if (active) setBusy(false);
    }
  }

  function select(id: string): void {
    if (id === players.state.managedId) return;
    if (dirty() && !confirm('Discard your unsaved player settings?')) return;
    setError('');
    void players.showManaged(id);
  }

  return (
    <ManagementDialog
      title='Manage players'
      opener={props.opener}
      beforeClose={() =>
        !busy() &&
        ((!dirty() && !name().trim()) ||
          confirm('Discard your unsaved player settings?'))}
      onDismiss={() => showManagement(null)}
    >
      {() => (
        <div class='manager-flow'>
          <Select
            label='Player to manage'
            options={players.state.players.map(({ id, name }) => ({
              value: id,
              label: name,
            }))}
            value={players.state.managedId ?? ''}
            disabled={busy()}
            onChange={select}
          />
          <Show when={error() || players.state.managedError}>
            <p class='manager-error' role='alert'>
              {error() || playerMessage(players.state.managedError)}
            </p>
          </Show>
          <Show when={players.state.managedError}>
            <Button onClick={() => void players.refreshManaged()}>
              Retry player
            </Button>
          </Show>
          <Show
            when={managed()?.id}
            keyed
            fallback={
              <Show
                when={players.state.managedId && !players.state.managedError}
              >
                <p role='status'>Loading player...</p>
              </Show>
            }
          >
            {(id) => {
              const [draft, setDraft] = draftScope()!;
              return (
                <PlayerSettings
                  player={managed()!}
                  busy={busy()}
                  draft={draft()}
                  edit={(changes) =>
                    setDraft((old) => ({ ...old, ...changes }))}
                  save={(options) =>
                    void run(
                      () => players.patch(id, options),
                      () => setDraft({}),
                    )}
                  remove={() => void run(() => players.remove(id))}
                  makeDefault={() => void run(() => players.setDefault(id))}
                />
              );
            }}
          </Show>
          <form
            class='manager-form manager-section'
            onSubmit={(event) => {
              event.preventDefault();
              if (name().trim()) {
                void run(
                  () => players.create(name().trim()),
                  () => setName(''),
                );
              }
            }}
          >
            <h3>Create a player</h3>
            <label class='manager-field'>
              <span>New player name</span>
              <input
                name='new-player'
                value={name()}
                onInput={(event) => setName(event.currentTarget.value)}
                required
                disabled={busy()}
              />
            </label>
            <Button type='submit' disabled={busy() || !name().trim()}>
              Create player
            </Button>
          </form>
        </div>
      )}
    </ManagementDialog>
  );
}
