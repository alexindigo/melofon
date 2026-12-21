import type { Me, Page, SessionLabel, UserRef } from '../protocol/types.ts';
import { ApiError } from '../protocol/errors.ts';
import {
  adminRequest,
  createSettingsRead,
  type SettingsPorts,
} from './settings-resource.ts';

export interface AdminUser extends UserRef {
  displayName: string;
  email: string | null;
  role: Me['role'];
  rights: string[];
  createdAtMs: number;
  lastLoginAtMs: number | null;
  lastAccessAtMs: number | null;
}

export interface AccountSession extends SessionLabel {
  userAgent: string;
  createdAtMs: number;
  lastUsedAtMs: number;
  isCurrent: boolean;
}

export type SessionList = Page & { sessions: AccountSession[] };
export type UserFields = {
  username: string;
  displayName: string | null;
  email: string | null;
  role: Me['role'];
};

export function changedUserFields(
  user: UserFields,
  next: UserFields,
): Partial<UserFields> {
  return {
    ...(user.username !== next.username && { username: next.username }),
    ...(user.displayName !== next.displayName &&
      { displayName: next.displayName }),
    ...(user.email !== next.email && { email: next.email }),
    ...(user.role !== next.role && { role: next.role }),
  };
}

export function lastAdminError(error: unknown): string | undefined {
  return error instanceof ApiError && error.code === 'last_admin'
    ? 'At least one administrator must remain. Make another user an administrator first.'
    : undefined;
}

export function createAdminUsers(ports: SettingsPorts) {
  const root = '/admin/users';
  const right = 'admin.users';
  function path(id: string): string {
    return `${root}/${encodeURIComponent(id)}`;
  }

  function list() {
    return createSettingsRead(ports, async function read(signal) {
      const data = await adminRequest<Page & { users: AdminUser[] }>(
        ports,
        right,
        root,
        { signal },
      );
      return data.users;
    }, (changes) => !!changes.users);
  }

  function detail(id: string) {
    return createSettingsRead(ports, async function read(signal) {
      const { user } = await adminRequest<{ user: AdminUser }>(
        ports,
        right,
        path(id),
        { signal },
      );
      return user;
    }, (changes) => {
      const ids = changes.users?.ids;
      return ids === '*' || !!ids?.includes(id);
    });
  }

  function sessions(id: string) {
    return createSettingsRead(ports, async function read(signal) {
      const data = await adminRequest<SessionList>(
        ports,
        right,
        `${path(id)}/sessions`,
        { signal },
      );
      return data.sessions;
    }, (changes) => {
      const ids = changes.users?.ids;
      return ids === '*' || !!ids?.includes(id) ||
        (!!changes.sessions && id === ports.account()?.id);
    });
  }

  function add(fields: UserFields & { password: string }) {
    return adminRequest<{ user: AdminUser }>(ports, right, root, {
      method: 'POST',
      body: fields,
      priority: 'interactive',
    });
  }

  function update(id: string, fields: Partial<UserFields>) {
    return adminRequest<{ user: AdminUser }>(ports, right, path(id), {
      method: 'PATCH',
      body: fields,
      priority: 'interactive',
    });
  }

  function resetPassword(id: string, password: string) {
    return adminRequest<{ user: AdminUser }>(
      ports,
      right,
      `${path(id)}/password`,
      { method: 'PUT', body: { new: password }, priority: 'interactive' },
    );
  }

  function revokeSessions(id: string) {
    return adminRequest<void>(ports, right, `${path(id)}/sessions`, {
      method: 'DELETE',
      priority: 'interactive',
    });
  }

  async function remove(id: string, username: string, confirmation: string) {
    if (id === ports.account()?.id || username !== confirmation) {
      throw new ApiError(403, {
        code: 'confirmation_required',
        message: 'To delete another account, type its username exactly.',
      });
    }
    await adminRequest<void>(ports, right, path(id), {
      method: 'DELETE',
      priority: 'interactive',
    }, 'admin-users-delete');
  }

  return {
    list,
    detail,
    sessions,
    add,
    update,
    resetPassword,
    revokeSessions,
    remove,
  };
}
