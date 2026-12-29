import { createSignal, For, onCleanup, Show } from 'solid-js';
import {
  changedUserFields,
  lastAdminError,
  type UserFields,
} from '../../../client/admin-users.ts';
import type { User } from '../../../protocol/admin.ts';
import { RouteLink } from '../../components/LibraryParts.tsx';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';
import { Select } from '../../primitives/Select.tsx';
import {
  guardSettingsForm,
  settingsDate,
  SettingsError,
  settingsError,
  SettingsReadStatus,
  useSettingsAction,
} from './SettingsParts.tsx';

const usersRoute = { section: 'settings', view: 'users' } as const;
const roles = [{ value: 'user', label: 'User' }, {
  value: 'admin',
  label: 'Administrator',
}] as const;
const emptyUser: UserFields = {
  username: '',
  displayName: null,
  email: null,
  role: 'user',
};

function UserForm(props: { user?: User; saved(id: string): void }) {
  const app = useApp();
  const [draft, setDraft] = createSignal<Partial<UserFields>>({});
  const [password, setPassword] = createSignal('');
  const action = useSettingsAction((error) =>
    lastAdminError(error) ?? settingsError(error)
  );
  const current = () => props.user ?? emptyUser;
  const values = () => ({ ...current(), ...draft() });
  const changes = () => changedUserFields(current(), values());
  const dirty = () => !!Object.keys(changes()).length || !!password();
  guardSettingsForm(dirty);

  function change<K extends keyof UserFields>(
    key: K,
    value: UserFields[K],
  ): void {
    setDraft((old) => ({ ...old, [key]: value }));
  }

  function save(event: SubmitEvent): void {
    event.preventDefault();
    const id = props.user?.id;
    const { username, displayName, email, role } = values();
    const fields = { username, displayName, email, role };
    void action.run(
      () =>
        id
          ? app.adminUsers.update(id, changedUserFields(current(), fields))
          : app.adminUsers.add({ ...fields, password: password() }),
      ({ user }) => {
        setDraft({});
        setPassword('');
        props.saved(user.id);
      },
    );
  }

  return (
    <form
      class='settings-card settings-form'
      aria-label={props.user ? 'Edit user' : 'Add user'}
      onSubmit={save}
    >
      <h2>{props.user ? 'User details' : 'Add user'}</h2>
      <fieldset disabled={action.busy()}>
        <label>
          Username<input
            name='username'
            required
            autocomplete='off'
            value={values().username}
            onInput={(event) => change('username', event.currentTarget.value)}
          />
        </label>
        <label>
          Display name<input
            name='displayName'
            value={values().displayName ?? ''}
            onInput={(event) =>
              change('displayName', event.currentTarget.value || null)}
          />
        </label>
        <label>
          Email<input
            name='email'
            type='email'
            value={values().email ?? ''}
            onInput={(event) =>
              change('email', event.currentTarget.value || null)}
          />
        </label>
        <div class='settings-field'>
          <span>Role</span>
          <Select
            label='Role'
            options={roles}
            value={values().role}
            onChange={(value) => change('role', value)}
          />
        </div>
        <Show when={!props.user}>
          <label>
            Password<input
              name='password'
              type='password'
              required
              autocomplete='new-password'
              value={password()}
              onInput={(event) => setPassword(event.currentTarget.value)}
            />
          </label>
        </Show>
      </fieldset>
      <SettingsError message={action.error()} />
      <Button
        variant='primary'
        type='submit'
        disabled={action.busy() || !dirty()}
      >
        {props.user ? 'Save user' : 'Create user'}
      </Button>
    </form>
  );
}

function UserList() {
  const app = useApp();
  const users = app.adminUsers.list();
  onCleanup(users.dispose);
  return (
    <>
      <section class='settings-card' aria-label='User accounts'>
        <h2>User accounts</h2>
        <SettingsReadStatus state={users.state} retry={users.refresh} />
        <Show when={users.state.data}>
          {(data) => (
            <div class='settings-table-wrap'>
              <table class='settings-table'>
                <thead>
                  <tr>
                    <th scope='col'>Username</th>
                    <th scope='col'>Display name</th>
                    <th scope='col'>Role</th>
                  </tr>
                </thead>
                <tbody>
                  <For
                    each={data()}
                    keyed={(user) => user.id}
                    fallback={
                      <tr>
                        <td colspan='3'>No users found.</td>
                      </tr>
                    }
                  >
                    {(user) => (
                      <tr>
                        <th scope='row'>
                          <RouteLink route={{ ...usersRoute, id: user().id }}>
                            {user().username}
                          </RouteLink>
                        </th>
                        <td>{user().displayName}</td>
                        <td>
                          {user().role === 'admin' ? 'Administrator' : 'User'}
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          )}
        </Show>
      </section>
      <UserForm saved={(id) => app.navigate({ ...usersRoute, id })} />
    </>
  );
}

function UserSessions(props: { id: string; self: boolean }) {
  const app = useApp();
  const sessions = app.adminUsers.sessions(props.id);
  const revoke = useSettingsAction();
  const [confirming, setConfirming] = createSignal(false);
  onCleanup(sessions.dispose);

  function revokeAll(): void {
    void revoke.run(() => app.adminUsers.revokeSessions(props.id), () => {
      if (props.self) app.endSession();
      else void sessions.refresh();
      setConfirming(false);
    });
  }
  return (
    <section class='settings-card' aria-label='User sessions'>
      <h2>Sessions</h2>
      <SettingsReadStatus state={sessions.state} retry={sessions.refresh} />
      <Show when={sessions.state.data}>
        {(data) => (
          <>
            <ul class='settings-list'>
              <For each={data()} fallback={<li>No active sessions.</li>}>
                {(session) => (
                  <li>
                    <strong>
                      {session.deviceName}
                      {session.isCurrent ? ' (this session)' : ''}
                    </strong>
                    <span>Last used {settingsDate(session.lastUsedAtMs)}</span>
                  </li>
                )}
              </For>
            </ul>
            <Show when={data().length > 0}>
              <Show
                when={confirming()}
                fallback={
                  <Button onClick={() => setConfirming(true)}>
                    Revoke all sessions
                  </Button>
                }
              >
                <p>
                  {props.self
                    ? 'This will sign you out on every device, including this one.'
                    : 'This will sign this user out on every device.'}
                </p>
                <div class='settings-action-row'>
                  <Button
                    disabled={revoke.busy()}
                    onClick={() => setConfirming(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    class='settings-danger'
                    disabled={revoke.busy()}
                    onClick={revokeAll}
                  >
                    Confirm revoke all
                  </Button>
                </div>
              </Show>
            </Show>
          </>
        )}
      </Show>
      <SettingsError message={revoke.error()} />
    </section>
  );
}

function PasswordReset(props: { id: string; revokeDone(): void }) {
  const app = useApp();
  const [password, setPassword] = createSignal('');
  const [saved, setSaved] = createSignal(false);
  const action = useSettingsAction();
  guardSettingsForm(() => !!password());
  function reset(event: SubmitEvent): void {
    event.preventDefault();
    setSaved(false);
    void action.run(
      () => app.adminUsers.resetPassword(props.id, password()),
      () => {
        setPassword('');
        setSaved(true);
        props.revokeDone();
      },
    );
  }
  return (
    <form
      class='settings-card settings-form'
      aria-label='Reset password'
      onSubmit={reset}
    >
      <h2>Reset password</h2>
      <p>Changing this user's password ends all of their sessions.</p>
      <label>
        New password<input
          type='password'
          name='new'
          autocomplete='new-password'
          required
          disabled={action.busy()}
          value={password()}
          onInput={(event) => setPassword(event.currentTarget.value)}
        />
      </label>
      <Button type='submit' disabled={action.busy() || !password()}>
        Reset password
      </Button>
      <Show when={saved()}>
        <p role='status'>Password reset. Sessions revoked.</p>
      </Show>
      <SettingsError message={action.error()} />
    </form>
  );
}

function DeleteUser(props: { user: User }) {
  const app = useApp();
  const [confirmation, setConfirmation] = createSignal('');
  const action = useSettingsAction((error) =>
    lastAdminError(error) ?? settingsError(error)
  );
  function remove(event: SubmitEvent): void {
    event.preventDefault();
    void action.run(
      () =>
        app.adminUsers.remove(
          props.user.id,
          props.user.username,
          confirmation(),
        ),
      () => app.navigate(usersRoute),
    );
  }
  return (
    <form
      class='settings-card settings-form'
      aria-label='Delete user'
      onSubmit={remove}
    >
      <h2>Delete user</h2>
      <p>This removes the user and their personal data. It cannot be undone.</p>
      <label>
        Type <strong>{props.user.username}</strong> to confirm<input
          name='confirmation'
          autocomplete='off'
          disabled={action.busy()}
          value={confirmation()}
          onInput={(event) => setConfirmation(event.currentTarget.value)}
        />
      </label>
      <Button
        type='submit'
        class='settings-danger'
        disabled={action.busy() || confirmation() !== props.user.username}
      >
        Delete user
      </Button>
      <SettingsError message={action.error()} />
    </form>
  );
}

function UserDetail(props: { id: string }) {
  const app = useApp();
  const user = app.adminUsers.detail(props.id);
  const self = () => props.id === app.account()?.id;
  onCleanup(user.dispose);
  return (
    <>
      <RouteLink class='settings-back' route={usersRoute}>All users</RouteLink>
      <SettingsReadStatus state={user.state} retry={user.refresh} />
      <Show when={user.state.data}>
        {(data) => (
          <>
            <UserForm user={data()} saved={() => void user.refresh()} />
            <UserSessions id={props.id} self={self()} />
            <Show when={!self()}>
              <PasswordReset
                id={props.id}
                revokeDone={() => void user.refresh()}
              />
              <Show when={app.featureAvailable('admin-users-delete')}>
                <DeleteUser user={data()} />
              </Show>
            </Show>
          </>
        )}
      </Show>
    </>
  );
}

export function UsersView(props: { id?: string }) {
  return (
    <Show when={props.id} keyed fallback={<UserList />}>
      {(id) => <UserDetail id={id} />}
    </Show>
  );
}
