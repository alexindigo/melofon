import type { User } from '../protocol/admin.ts';
import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import {
  adminRequest,
  createSettingsRead,
  type SettingsPorts,
} from './settings-resource.ts';

export type UserFields = Pick<User, 'username' | 'email' | 'role'> & {
  displayName: string | null;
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
      const data = await adminRequest<ApiResponse<'GET /admin/users'>>(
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
      const { user } = await adminRequest<
        ApiResponse<'GET /admin/users/{id}'>
      >(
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
      const data = await adminRequest<
        ApiResponse<'GET /admin/users/{id}/sessions'>
      >(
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
    return adminRequest<ApiResponse<'POST /admin/users'>>(ports, right, root, {
      method: 'POST',
      body: fields,
      priority: 'interactive',
    });
  }

  function update(id: string, fields: Partial<UserFields>) {
    return adminRequest<ApiResponse<'PATCH /admin/users/{id}'>>(
      ports,
      right,
      path(id),
      { method: 'PATCH', body: fields, priority: 'interactive' },
    );
  }

  function resetPassword(id: string, password: string) {
    return adminRequest<ApiResponse<'PUT /admin/users/{id}/password'>>(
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
