import { createMemo, createSignal, onCleanup, Show } from 'solid-js';
import { serverField } from '../../../client/admin-settings.ts';
import { RouteLink } from '../../components/LibraryParts.tsx';
import { SchemaSettingsForm } from '../../components/SchemaSettingsForm.tsx';
import { useApp } from '../../context.ts';
import { Select } from '../../primitives/Select.tsx';
import {
  guardSettingsForm,
  settingsError,
  SettingsReadStatus,
} from './SettingsParts.tsx';

function ServerSettings(props: { id?: string }) {
  const app = useApp();
  const read = props.id
    ? app.adminSettings.detail(props.id)
    : app.adminSettings.list();
  onCleanup(read.dispose);
  const [category, setCategory] = createSignal('');
  const rows = () => read.state.data ?? [];
  const fields = createMemo(() => rows().map(serverField));
  const categories = createMemo(() =>
    [...new Set(rows().map((row) => row.category))].sort()
  );
  const current = () =>
    categories().includes(category()) ? category() : categories()[0];
  const visible = () =>
    rows().filter((row) => row.category === current()).map((row) => row.key);

  return (
    <>
      <section class='settings-card' aria-label='Server configuration'>
        <h2>Server configuration</h2>
        <p>
          Change live settings for this server. Reset removes a saved override.
        </p>
        <Show when={!props.id && categories().length}>
          <div class='settings-action-row'>
            <span>Category</span>
            <Select
              label='Setting category'
              options={categories().map((value) => ({ value, label: value }))}
              value={current()}
              onChange={setCategory}
            />
          </div>
        </Show>
        <Show when={props.id}>
          <RouteLink
            class='settings-back'
            route={{ section: 'settings', view: 'server' }}
          >
            All server settings
          </RouteLink>
        </Show>
        <SettingsReadStatus state={read.state} retry={read.refresh} />
        <Show when={read.state.data && !rows().length}>
          <p role='status'>No server settings to show.</p>
        </Show>
      </section>
      <Show when={read.state.data}>
        <SchemaSettingsForm
          label='Server settings'
          fields={fields()}
          visible={visible()}
          save={app.adminSettings.save}
          reload={read.refresh}
          guard={guardSettingsForm}
          errorMessage={settingsError}
        />
      </Show>
    </>
  );
}

export function ServerSettingsView(props: { id?: string }) {
  return (
    <Show when={props.id ?? true} keyed>
      {(key) => <ServerSettings id={key === true ? undefined : key} />}
    </Show>
  );
}
