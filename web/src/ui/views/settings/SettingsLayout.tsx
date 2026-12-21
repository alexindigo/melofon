import { For, Match, Show, Switch } from 'solid-js';
import {
  proposalsFeature,
  proposalsRight,
} from '../../../client/admin-proposals.ts';
import { hasRight } from '../../../protocol/capabilities.ts';
import { RouteLink } from '../../components/LibraryParts.tsx';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';
import { Icon } from '../../primitives/Icon.tsx';
import { Screen } from '../../primitives/Screen.tsx';
import { HatsView } from './HatsView.tsx';
import { LibrariesView } from './LibrariesView.tsx';
import { LogView } from './LogView.tsx';
import { OverviewView } from './OverviewView.tsx';
import { PluginsView } from './PluginsView.tsx';
import { ProposalsView } from './ProposalsView.tsx';
import { ServerSettingsView } from './ServerSettingsView.tsx';
import { SettingsError, useSettingsAction } from './SettingsParts.tsx';
import { UsersView } from './UsersView.tsx';

const sections = [
  { id: 'overview', title: 'Overview', rights: ['admin.serverDiagnostics'] },
  { id: 'users', title: 'Users', rights: ['admin.users'] },
  {
    id: 'libraries',
    title: 'Libraries & Scans',
    rights: ['admin.libraries', 'admin.scans'],
  },
  { id: 'server', title: 'Server Settings', rights: ['admin.settings'] },
  { id: 'plugins', title: 'Plugins', rights: ['admin.plugins'] },
  {
    id: 'proposals',
    title: 'Proposals',
    rights: [proposalsRight],
    feature: proposalsFeature,
  },
  { id: 'hats', title: 'Protocol Hats', rights: ['admin.hats'] },
  { id: 'log', title: 'Log', rights: ['admin.log'] },
] as const;

function AccountHome() {
  const app = useApp();
  const action = useSettingsAction(() => 'Could not sign out. Try again.');
  return (
    <section class='settings-account' aria-label='Account'>
      <h2>Account</h2>
      <p>{app.account()?.displayName}</p>
      <Show when={app.shares.available()}>
        <RouteLink route={{ section: 'settings', view: 'shares' }}>
          Manage shares
        </RouteLink>
      </Show>
      <Button
        disabled={app.session.state.isSigningOut}
        onClick={() => void action.run(app.session.signOut)}
      >
        <Icon name='signOut' />
        <span>
          {app.session.state.isSigningOut ? 'Signing out...' : 'Sign out'}
        </span>
      </Button>
      <SettingsError message={action.error()} />
    </section>
  );
}

export function SettingsLayout(props: { view?: string; id?: string }) {
  const app = useApp();
  function allowed(section: typeof sections[number]): boolean {
    return section.rights.some((right) => hasRight(app.account(), right)) &&
      (!('feature' in section) || app.featureAvailable(section.feature));
  }
  function selected() {
    return sections.find((section) =>
      section.id === props.view &&
      (!props.id || section.id === 'users' || section.id === 'server' ||
        section.id === 'plugins' || section.id === 'proposals') &&
      allowed(section)
    );
  }
  return (
    <Screen title={selected()?.title ?? 'Settings'}>
      <div class='settings-layout'>
        <nav class='settings-nav' aria-label='Settings sections'>
          <RouteLink
            class='nav-link'
            route={{ section: 'settings' }}
            current={!props.view}
          >
            Account
          </RouteLink>
          <Show when={sections.some(allowed)}>
            <h2>Administration</h2>
            <For each={sections.filter(allowed)}>
              {(item) => (
                <RouteLink
                  class='nav-link'
                  route={{ section: 'settings', view: item.id }}
                  current={selected() === item}
                >
                  {item.title}
                </RouteLink>
              )}
            </For>
          </Show>
        </nav>
        <div class='settings-page'>
          <Switch
            fallback={<p role='status'>This settings page is not available.</p>}
          >
            <Match when={!props.view}>
              <AccountHome />
            </Match>
            <Match when={selected()?.id === 'overview'}>
              <OverviewView />
            </Match>
            <Match when={selected()?.id === 'users'}>
              <UsersView id={props.id} />
            </Match>
            <Match when={selected()?.id === 'libraries'}>
              <LibrariesView />
            </Match>
            <Match when={selected()?.id === 'server'}>
              <ServerSettingsView id={props.id} />
            </Match>
            <Match when={selected()?.id === 'plugins'}>
              <PluginsView id={props.id} />
            </Match>
            <Match when={selected()?.id === 'proposals'}>
              <ProposalsView id={props.id} />
            </Match>
            <Match when={selected()?.id === 'hats'}>
              <HatsView />
            </Match>
            <Match when={selected()?.id === 'log'}>
              <LogView />
            </Match>
          </Switch>
        </div>
      </div>
    </Screen>
  );
}
