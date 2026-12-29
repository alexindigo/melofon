import { For, onCleanup, Show } from 'solid-js';
import { pluginFields } from '../../../client/admin-plugins.ts';
import { RouteLink } from '../../components/LibraryParts.tsx';
import { SchemaSettingsForm } from '../../components/SchemaSettingsForm.tsx';
import { useApp } from '../../context.ts';
import {
  guardSettingsForm,
  SettingsError,
  settingsError,
  SettingsReadStatus,
} from './SettingsParts.tsx';

function PluginList() {
  const app = useApp();
  const list = app.adminPlugins.list();
  onCleanup(list.dispose);
  return (
    <section class='settings-card' aria-label='Lookup plugins'>
      <h2>Lookup plugins</h2>
      <p>Manage metadata providers and their access to the network.</p>
      <SettingsReadStatus state={list.state} retry={list.refresh} />
      <Show when={list.state.data}>
        <ul class='settings-list settings-library-list'>
          <For
            each={list.state.data}
            keyed={(plugin) => plugin.id}
            fallback={<li>No plugins discovered.</li>}
          >
            {(plugin) => (
              <li>
                <h3>
                  <RouteLink
                    route={{
                      section: 'settings',
                      view: 'plugins',
                      id: plugin().id,
                    }}
                  >
                    {plugin().name}
                  </RouteLink>
                </h3>
                <p>
                  {plugin().state} /{' '}
                  {plugin().origin === 'builtin'
                    ? 'Built-in'
                    : 'Local override'}
                  {plugin().version ? ` / ${plugin().version}` : ''}
                </p>
                <SettingsError message={plugin().error ?? undefined} />
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}

function PluginView(props: { id: string }) {
  const app = useApp();
  const read = app.adminPlugins.detail(props.id);
  onCleanup(read.dispose);
  return (
    <>
      <RouteLink
        class='settings-back'
        route={{ section: 'settings', view: 'plugins' }}
      >
        All plugins
      </RouteLink>
      <SettingsReadStatus state={read.state} retry={read.refresh} />
      <Show when={read.state.data}>
        {(plugin) => (
          <>
            <section class='settings-card' aria-label='Plugin status'>
              <h2>{plugin().name}</h2>
              <p role='status'>State: {plugin().state}</p>
              <p>
                Approved hosts:{' '}
                {plugin().network.approvedHosts.join(', ') || 'None'}
              </p>
              <SettingsError message={plugin().error ?? undefined} />
            </section>
            <SchemaSettingsForm
              label='Plugin settings'
              fields={pluginFields(plugin())}
              save={(changes) => app.adminPlugins.save(plugin(), changes)}
              reload={read.refresh}
              guard={guardSettingsForm}
              errorMessage={settingsError}
            />
          </>
        )}
      </Show>
    </>
  );
}

export function PluginsView(props: { id?: string }) {
  return (
    <Show when={props.id} keyed fallback={<PluginList />}>
      {(id) => <PluginView id={id} />}
    </Show>
  );
}
