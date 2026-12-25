import { For, Match, Show, Switch } from 'solid-js';
import {
  proposalsFeature,
  proposalsRight,
} from '../../../client/admin-proposals.ts';
import { hasRight } from '../../../protocol/capabilities.ts';
import { RouteLink } from '../../components/LibraryParts.tsx';
import { useApp } from '../../context.ts';
import { Screen } from '../../primitives/Screen.tsx';
import { SharesView } from '../SharesView.tsx';
import { AccountView } from './AccountView.tsx';
import { BookmarksView } from './BookmarksView.tsx';
import { HatsView } from './HatsView.tsx';
import { LibrariesView } from './LibrariesView.tsx';
import { LogView } from './LogView.tsx';
import { OverviewView } from './OverviewView.tsx';
import { PasswordView } from './PasswordView.tsx';
import { PluginsView } from './PluginsView.tsx';
import { ProposalsView } from './ProposalsView.tsx';
import { ServerSettingsView } from './ServerSettingsView.tsx';
import { SessionsView } from './SessionsView.tsx';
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
    title: 'Suggestions',
    feature: proposalsFeature,
  },
  { id: 'hats', title: 'Protocol Hats', rights: ['admin.hats'] },
  { id: 'log', title: 'Log', rights: ['admin.log'] },
] as const;

export function SettingsLayout(props: { view?: string; id?: string }) {
  const app = useApp();
  const personal = [
    { id: 'password', title: 'Password' },
    { id: 'sessions', title: 'Sessions' },
    { id: 'bookmarks', title: 'Bookmarks', available: app.bookmarksAvailable },
    { id: 'shares', title: 'Shares', available: app.shares.available },
  ];
  const personalAllowed = () =>
    personal.filter((item) => item.available?.() ?? true);
  const personalSelected = () =>
    props.id
      ? undefined
      : personalAllowed().find((item) => item.id === props.view);
  function allowed(section: typeof sections[number]): boolean {
    const account = app.account();
    if (section.id === 'proposals') {
      return hasRight(account, proposalsRight(account)) &&
        app.featureAvailable(section.feature);
    }
    return section.rights.some((right) => hasRight(account, right));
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
    <Screen
      title={selected()?.title ?? personalSelected()?.title ?? 'Settings'}
    >
      <div class='settings-layout'>
        <nav class='settings-nav' aria-label='Settings sections'>
          <RouteLink
            class='nav-link'
            route={{ section: 'settings' }}
            current={!props.view}
          >
            Account
          </RouteLink>
          <For each={personalAllowed()}>
            {(item) => (
              <RouteLink
                class='nav-link'
                route={{ section: 'settings', view: item.id }}
                current={personalSelected() === item}
              >
                {item.title}
              </RouteLink>
            )}
          </For>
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
              <AccountView />
            </Match>
            <Match when={personalSelected()?.id === 'password'}>
              <PasswordView />
            </Match>
            <Match when={personalSelected()?.id === 'sessions'}>
              <SessionsView />
            </Match>
            <Match when={personalSelected()?.id === 'bookmarks'}>
              <BookmarksView />
            </Match>
            <Match when={personalSelected()?.id === 'shares'}>
              <SharesView />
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
