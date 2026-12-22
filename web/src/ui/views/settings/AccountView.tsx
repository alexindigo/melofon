import { createMemo, createSignal, Show } from 'solid-js';
import {
  type ProfileDraft,
  type ProfileField,
  profilePatch,
} from '../../../client/account-fields.ts';
import { defaultViews, labels } from '../../../client/shell.ts';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';
import { Icon } from '../../primitives/Icon.tsx';
import { Select } from '../../primitives/Select.tsx';
import {
  guardSettingsForm,
  SettingsError,
  settingsError,
  useSettingsAction,
} from './SettingsParts.tsx';

function ProfileCard() {
  const app = useApp();
  const [draft, edit] = createSignal<ProfileDraft>({});
  const [saved, setSaved] = createSignal(false);
  const action = useSettingsAction();
  const patch = createMemo(() => {
    const me = app.account();
    return me ? profilePatch(me, draft()) : {};
  });
  const dirty = () => Object.keys(patch()).length > 0;
  guardSettingsForm(dirty);
  function field(key: ProfileField) {
    return draft()[key] ?? app.account()?.[key] ?? '';
  }
  function change(key: ProfileField, value: string): void {
    edit((previous) => ({ ...previous, [key]: value }));
    setSaved(false);
  }
  function save(event: SubmitEvent): void {
    event.preventDefault();
    if (!dirty()) return;
    void action.run(() => app.session.updateProfile(patch()), () => {
      edit({});
      setSaved(true);
    });
  }
  return (
    <section class='settings-card' aria-label='Profile'>
      <h2>Profile</h2>
      <form class='settings-form' aria-label='Edit profile' onSubmit={save}>
        <fieldset disabled={action.busy() || app.session.state.isSigningOut}>
          <label>
            Display name
            <input
              name='displayName'
              autocomplete='nickname'
              value={field('displayName')}
              onInput={(event) =>
                change('displayName', event.currentTarget.value)}
            />
          </label>
          <label>
            Email
            <input
              name='email'
              type='email'
              autocomplete='email'
              value={field('email')}
              onInput={(event) => change('email', event.currentTarget.value)}
            />
          </label>
          <small class='settings-secondary'>
            Leave a field empty to clear it.
          </small>
          <div class='settings-action-row'>
            <Button type='submit' variant='primary' disabled={!dirty()}>
              Save profile
            </Button>
            <Show when={saved()}>
              <span role='status'>Profile saved.</span>
            </Show>
          </div>
        </fieldset>
        <SettingsError message={action.error()} />
      </form>
    </section>
  );
}

function LanguageField() {
  const { preferences } = useApp();
  const [draft, edit] = createSignal<string>();
  const language = () =>
    String(preferences.state.snapshot?.preferences.language ?? '');
  const value = () => draft() ?? language();
  const dirty = () => value().trim() !== language();
  guardSettingsForm(dirty);
  function save(event: SubmitEvent): void {
    event.preventDefault();
    if (!dirty()) return;
    preferences.update({ language: value().trim() || null });
    edit(undefined);
  }
  return (
    <form
      class='settings-form'
      aria-label='Language preference'
      onSubmit={save}
    >
      <label>
        Language
        <input
          name='language'
          value={value()}
          placeholder='Not set'
          maxlength={35}
          pattern='[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*'
          aria-describedby='account-language-help'
          onInput={(event) => edit(event.currentTarget.value)}
        />
      </label>
      <small class='settings-secondary' id='account-language-help'>
        Language tag, e.g. en-US. Leave empty to reset. This WebUI is in
        English.
      </small>
      <Button type='submit' disabled={!dirty()}>Save language</Button>
    </form>
  );
}

function PreferencesCard() {
  const app = useApp();
  const { preferences, downloads } = app;
  const snapshot = () => preferences.state.snapshot;
  const values = () => snapshot()?.preferences;
  const views = () => [
    { value: '', label: 'Albums' },
    ...defaultViews.filter((view) =>
      view !== 'albums' &&
      (view !== 'favorites' || app.favoritesAvailable())
    )
      .map((view) => ({ value: view as string, label: labels[view] })),
  ];
  const defaultView = () => {
    const stored = values()?.defaultView;
    return views().find(({ value }) => value === stored)?.value ?? '';
  };
  const gain = () => {
    const stored = values()?.replayGainMode;
    return stored === 'track' || stored === 'album' ? stored : 'off';
  };
  return (
    <section class='settings-card' aria-label='Preferences'>
      <h2>Preferences</h2>
      <Show when={preferences.state.error}>
        <div class='settings-action-row'>
          <SettingsError message={settingsError(preferences.state.error)} />
          <Button onClick={preferences.retry}>Refresh preferences</Button>
        </div>
      </Show>
      <Show
        when={snapshot()}
        fallback={
          <Show when={!preferences.state.error}>
            <p role='status'>Loading...</p>
          </Show>
        }
      >
        <div class='account-preference-grid'>
          <div class='settings-field'>
            <span>Library view</span>
            <Select
              label='Library view'
              value={app.viewMode()}
              onChange={app.setViewMode}
              options={[{ value: 'grid', label: 'Artwork' }, {
                value: 'list',
                label: 'List',
              }]}
            />
          </div>
          <div class='settings-field'>
            <span>Default view</span>
            <Select
              label='Default view'
              value={defaultView()}
              options={views()}
              onChange={(value) =>
                preferences.update({ defaultView: value || null })}
            />
          </div>
          <div class='settings-field'>
            <span>ReplayGain</span>
            <Select
              label='ReplayGain'
              value={gain()}
              options={[{ value: 'off', label: 'Off' }, {
                value: 'track',
                label: 'Track',
              }, { value: 'album', label: 'Album' }]}
              onChange={(value) =>
                preferences.update({ replayGainMode: value })}
            />
          </div>
          <div class='settings-field'>
            <span>Theme</span>
            <Button
              disabled={values()?.theme === 'light'}
              onClick={() => preferences.update({ theme: 'light' })}
            >
              {values()?.theme === 'light' ? 'Light' : 'Use Light'}
            </Button>
            <small class='settings-secondary'>
              Only Light is available in this WebUI.
            </small>
          </div>
        </div>
        <Show when={downloads.available()}>
          <label class='account-download-option'>
            <input
              type='checkbox'
              checked={downloads.compatibleTags()}
              onChange={(event) =>
                downloads.setCompatibleTags(event.currentTarget.checked)}
            />
            Use ID3v2.3 tags for MP3 downloads
          </label>
        </Show>
        <LanguageField />
      </Show>
    </section>
  );
}

export function AccountView() {
  const app = useApp();
  const action = useSettingsAction(() => 'Could not sign out. Try again.');
  function signOut(): void {
    if (app.confirmDiscard()) void action.run(app.session.signOut);
  }
  return (
    <>
      <section class='settings-card settings-account' aria-label='Account'>
        <div class='account-heading'>
          <div>
            <h2>{app.account()?.username}</h2>
            <p class='settings-secondary'>{app.account()?.displayName}</p>
          </div>
          <Button disabled={app.session.state.isSigningOut} onClick={signOut}>
            <Icon name='signOut' />
            <span>
              {app.session.state.isSigningOut ? 'Signing out...' : 'Sign out'}
            </span>
          </Button>
        </div>
        <SettingsError message={action.error()} />
      </section>
      <div class='account-settings-grid'>
        <ProfileCard />
        <PreferencesCard />
      </div>
    </>
  );
}
