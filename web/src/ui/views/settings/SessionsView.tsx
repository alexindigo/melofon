import { createSignal, For, onCleanup, Show } from 'solid-js';
import type { AccountSession } from '../../../protocol/types.ts';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';
import { AccountConfirm } from './AccountConfirm.tsx';
import { settingsDate, SettingsReadStatus } from './SettingsParts.tsx';

export function SessionsView() {
  const { session } = useApp();
  const devices = session.sessions();
  const [confirm, setConfirm] = createSignal<
    { device?: AccountSession; opener: HTMLElement }
  >();
  onCleanup(devices.dispose);
  return (
    <section class='settings-card' aria-label='Active sessions'>
      <h2>Active sessions</h2>
      <p class='settings-secondary'>
        Sign out a device or end all sessions for this account.
      </p>
      <SettingsReadStatus state={devices.state} retry={devices.refresh} />
      <ul
        class='settings-list account-device-list'
        aria-label='Signed-in devices'
      >
        <For each={devices.state.data} keyed={(device) => device.id}>
          {(device) => (
            <li>
              <div class='account-device'>
                <div class='account-device-facts'>
                  <strong>{device().deviceName}</strong>
                  <Show when={device().isCurrent}>
                    <span class='account-current-device'>Current session</span>
                  </Show>
                  <p class='settings-secondary'>
                    Last used {settingsDate(device().lastUsedAtMs)}
                  </p>
                </div>
                <Button
                  onClick={(event) =>
                    setConfirm({
                      device: device(),
                      opener: event.currentTarget,
                    })}
                >
                  {device().isCurrent
                    ? 'Sign out this session'
                    : 'Revoke session'}
                </Button>
              </div>
            </li>
          )}
        </For>
      </ul>
      <div class='settings-action-row'>
        <Button
          class='settings-danger'
          onClick={(event) => setConfirm({ opener: event.currentTarget })}
        >
          Sign out everywhere
        </Button>
      </div>
      <Show when={confirm()} keyed>
        {(request) => (
          <AccountConfirm
            title={request.device
              ? 'End this session?'
              : 'Sign out everywhere?'}
            accept={request.device ? 'End session' : 'Sign out everywhere'}
            opener={request.opener}
            dismiss={() => setConfirm(undefined)}
            run={async () => {
              if (request.device) {
                await session.revokeSession(request.device);
                if (!request.device.isCurrent) await devices.refresh();
              } else await session.revokeAllSessions();
            }}
          >
            {request.device
              ? `Sign out ${request.device.deviceName}${
                request.device.isCurrent ? ' (this device)' : ''
              }.`
              : 'This ends all of your sessions, including this one.'}
          </AccountConfirm>
        )}
      </Show>
    </section>
  );
}
