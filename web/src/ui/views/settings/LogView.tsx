import { createSignal, For, onCleanup, Show } from 'solid-js';
import { type LogLevel, logLevels } from '../../../client/admin-log.ts';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';
import { Dialog } from '../../primitives/Dialog.tsx';
import { Select } from '../../primitives/Select.tsx';
import {
  settingsDate,
  SettingsError,
  SettingsReadStatus,
  useSettingsAction,
} from './SettingsParts.tsx';

const levels = [
  { value: '' as const, label: 'All levels' },
  ...logLevels.map((value) => ({ value, label: value })),
];

export function LogView() {
  const app = useApp();
  const tail = app.adminLog.tail();
  onCleanup(tail.dispose);
  const [level, setLevel] = createSignal<LogLevel | ''>('');
  const [component, setComponent] = createSignal('');
  const [opener, setOpener] = createSignal<HTMLElement>();
  const clear = useSettingsAction();
  const filter = useSettingsAction();
  return (
    <section class='settings-card' aria-label='Diagnostic log'>
      <h2>Diagnostic log</h2>
      <p>
        Recent server activity, updated live. Filter by minimum level or exact
        component name.
      </p>
      <form
        class='settings-form'
        aria-label='Log filters'
        onSubmit={(event) => {
          event.preventDefault();
          void filter.run(() =>
            tail.setFilter({ level: level(), component: component() })
          );
        }}
      >
        <div class='settings-action-row'>
          <Select
            label='Minimum log level'
            options={levels}
            value={level()}
            onChange={setLevel}
          />
          <input
            aria-label='Log component'
            placeholder='Component'
            value={component()}
            onInput={(event) => setComponent(event.currentTarget.value)}
          />
          <Button type='submit' disabled={tail.state.clearing}>
            Apply filters
          </Button>
        </div>
        <SettingsError message={filter.error()} />
      </form>
      <div class='settings-action-row'>
        <a
          class='secondary-action'
          href={app.adminLog.downloadUrl()}
          download='melofon.log'
        >
          Download melofon.log
        </a>
        <Button
          class='settings-danger'
          disabled={clear.busy()}
          onClick={(event) => setOpener(event.currentTarget)}
        >
          Clear log
        </Button>
      </div>
      <SettingsError message={clear.error()} />
      <Show when={opener()}>
        {(button) => (
          <Dialog
            title='Clear diagnostic log?'
            opener={button()}
            onDismiss={() => setOpener(undefined)}
          >
            {(close) => (
              <div class='settings-card log-confirmation'>
                <p>
                  This removes the in-memory records. It does not delete output
                  already written elsewhere.
                </p>
                <div class='settings-action-row'>
                  <Button onClick={close}>Cancel</Button>
                  <Button
                    class='settings-danger'
                    onClick={() => {
                      close();
                      void clear.run(tail.clear);
                    }}
                  >
                    Clear records
                  </Button>
                </div>
              </div>
            )}
          </Dialog>
        )}
      </Show>
      <SettingsReadStatus state={tail.state} retry={tail.refresh} />
      <Show when={tail.state.data}>
        {(records) => (
          <>
            <Show when={tail.state.truncated}>
              <p class='settings-secondary'>
                Showing the most recent 1,000 matching records.
              </p>
            </Show>
            <Show
              when={records().length}
              fallback={<p role='status'>No matching log records.</p>}
            >
              <div
                class='settings-table-wrap log-table'
                tabindex='0'
                role='region'
                aria-label='Recent log records'
              >
                <table class='settings-table'>
                  <thead>
                    <tr>
                      <th scope='col'>Time</th>
                      <th scope='col'>Level</th>
                      <th scope='col'>Component</th>
                      <th scope='col'>Message</th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={records().toReversed()}>
                      {(row) => (
                        <tr>
                          <td>{settingsDate(row.recordedAtMs)}</td>
                          <td>{row.level}</td>
                          <td>{row.component}</td>
                          <td>
                            {row.message || row.event}
                            <Show when={Object.keys(row.fields).length}>
                              <details>
                                <summary>{row.event}</summary>
                                <pre>{JSON.stringify(row.fields, null, 2)}</pre>
                              </details>
                            </Show>
                          </td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}
