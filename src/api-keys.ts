import { createHash } from 'node:crypto';
import { encodeBase64Url } from '@std/encoding/base64url';
import type { Store } from './store/index.ts';
import type { ApiKeyLevel, ApiKeyRecord } from './store/api-keys.ts';
import type { UserRecord } from './store/users.ts';
import type { State } from './state.ts';
import type { Notify } from './notify.ts';
import { scopedLog } from './logging.ts';
import { UserError } from './user-errors.ts';

export type { ApiKeyLevel };

export interface KeysEnded {
  userId: string;
  keyIds: string[];
}

export function isApiKeyLevel(value: unknown): value is ApiKeyLevel {
  return value === 'readonly' || value === 'full' || value === 'admin';
}

export function effectiveApiKeyLevel(
  keyLevel: ApiKeyLevel,
  userRole: UserRecord['role'],
): ApiKeyLevel {
  return keyLevel === 'admin' && userRole !== 'admin' ? 'full' : keyLevel;
}

export function apiKeyTokenPrefix(key: string): string {
  return key.slice(0, 12);
}

function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

function withEffectiveLevel(apiKey: ApiKeyRecord, user: UserRecord) {
  return {
    ...apiKey,
    effectiveLevel: effectiveApiKeyLevel(apiKey.level, user.role),
  };
}

export function createApiKeys(
  store: Store,
  state: State,
  now: () => number = Date.now,
  notify?: Notify,
) {
  const listeners = new Set<(event: KeysEnded) => void>();
  const log = scopedLog('api-keys');

  function changed(userId: string, keyIds: string[]) {
    notify?.emit(['api-keys'], { 'api-keys': keyIds }, { userId });
  }

  function ended(event: KeysEnded) {
    if (!event.keyIds.length) return;
    for (const listener of [...listeners]) {
      try {
        listener(structuredClone(event));
      } catch (error) {
        log.event('api_key_listener_failed', { error });
      }
    }
    changed(event.userId, event.keyIds);
  }

  async function create(userId: string, input: {
    name: string;
    level: ApiKeyLevel;
    expiresAtMs?: number | null;
  }) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 120) {
      throw new UserError('invalid_input', 'name');
    }
    if (!isApiKeyLevel(input.level)) {
      throw new UserError('invalid_input', 'level');
    }
    const createdAtMs = now();
    const expiresAtMs = input.expiresAtMs ?? null;
    if (
      expiresAtMs !== null &&
      (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= createdAtMs)
    ) {
      throw new UserError('invalid_input', 'expiresAtMs');
    }
    const key = `mfk_${
      encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)))
    }`;
    const { user, apiKey } = await store.apiKeys.create(userId, {
      id: crypto.randomUUID(),
      name,
      prefix: apiKeyTokenPrefix(key),
      level: input.level,
      createdAtMs,
      lastUsedAtMs: null,
      expiresAtMs,
    }, hashApiKey(key));
    changed(userId, [apiKey.id]);
    return { key, apiKey: withEffectiveLevel(apiKey, user) };
  }

  async function revoke(caller: string, userId: string, id: string) {
    ended(await store.apiKeys.revoke(caller, userId, id));
  }

  return {
    create,
    async authenticate(key: string, options: { touch?: boolean } = {}) {
      if (!key.startsWith('mfk_')) return null;
      const touch = options.touch !== false;
      const intervalMs = touch
        ? Number(await state.getTyped('auth.sessionUpdateSeconds')) * 1000
        : 0;
      const { auth, ended: expired } = await store.apiKeys.authenticate(
        hashApiKey(key),
        now(),
        intervalMs,
        touch,
      );
      if (expired) ended(expired);
      if (!auth) return null;
      const { user, apiKey } = auth;
      return {
        user,
        apiKey,
        effectiveLevel: effectiveApiKeyLevel(apiKey.level, user.role),
      };
    },
    async list(userId: string, caller?: string) {
      const { user, keys } = await store.apiKeys.list(userId, caller);
      return keys.map((apiKey) => withEffectiveLevel(apiKey, user));
    },
    revoke,
    revokeOwn(caller: string, id: string) {
      return revoke(caller, caller, id);
    },
    onKeysEnded(listener: (event: KeysEnded) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ended,
  };
}

export type ApiKeys = ReturnType<typeof createApiKeys>;
