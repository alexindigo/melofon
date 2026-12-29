import { For, onCleanup, Show } from 'solid-js';
import { hatToggleBlocked } from '../../../client/admin-hats.ts';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';
import {
  SettingsError,
  SettingsReadStatus,
  useSettingsAction,
} from './SettingsParts.tsx';

export function HatsView() {
  const app = useApp();
  const read = app.adminHats.list();
  onCleanup(read.dispose);
  const action = useSettingsAction();
  return (
    <section class='settings-card' aria-label='Protocol hats'>
      <h2>Protocol hats</h2>
      <p>Manage installed protocol and route extensions.</p>
      <div class='settings-action-row'>
        <Button
          disabled={action.busy()}
          onClick={() =>
            void action.run(async () => {
              await app.adminHats.rescan();
              await read.refresh();
            })}
        >
          Rescan hats
        </Button>
      </div>
      <SettingsError message={action.error()} />
      <SettingsReadStatus state={read.state} retry={read.refresh} />
      <Show when={read.state.data}>
        {(data) => (
          <>
            <Show when={data().isRestartRequired}>
              <p class='settings-notice' role='status'>
                Restart Melofon to apply pending hat changes.
              </p>
            </Show>
            <ul class='settings-list settings-library-list'>
              <For
                each={data().hats}
                keyed={(hat) => hat.name}
                fallback={<li>No hats discovered.</li>}
              >
                {(hat) => (
                  <li>
                    <h3>{hat().name}</h3>
                    <p>
                      Runtime: {hat().state} / Configured:{' '}
                      {hat().isActive ? 'enabled' : 'disabled'}
                      {hat().isPendingRestart ? ' / Pending restart' : ''}
                    </p>
                    <Show
                      when={hat().ports.claimed.length ||
                        hat().ports.actual.length}
                    >
                      <p class='settings-secondary'>
                        Claimed ports:{' '}
                        {hat().ports.claimed.join(', ') || 'None'}{' '}
                        / Listening ports:{' '}
                        {hat().ports.actual.join(', ') || 'None'}
                      </p>
                    </Show>
                    <For each={hat().errors}>
                      {(error) => (
                        <p class='settings-error'>
                          {error.phase}: {error.message}
                        </p>
                      )}
                    </For>
                    <Show when={hatToggleBlocked(hat(), !hat().isActive)}>
                      <p class='settings-secondary'>
                        {hatToggleBlocked(hat(), !hat().isActive)}
                      </p>
                    </Show>
                    <div class='settings-action-row'>
                      <Button
                        disabled={action.busy() ||
                          !!hatToggleBlocked(hat(), !hat().isActive)}
                        onClick={() =>
                          void action.run(async () => {
                            try {
                              await app.adminHats.setActive(
                                hat(),
                                !hat().isActive,
                              );
                            } finally {
                              await read.refresh();
                            }
                          })}
                      >
                        {hat().isActive ? 'Deactivate' : 'Activate'}
                      </Button>
                    </div>
                  </li>
                )}
              </For>
            </ul>
          </>
        )}
      </Show>
    </section>
  );
}
