import type {
  ApiKeyLevel,
  HatContext,
  HatRequest,
  Session,
  User,
} from './types.ts';
import { isEffectiveAdmin } from './auth.ts';
import { core, fail } from './errors.ts';
import { onePage } from './list.ts';
import { instantMs } from './time.ts';

// Report the native API's existing role checks; this does not authorize requests.
export function rightsForRole(role: User['role']): string[] {
  if (role !== 'admin') return [];
  return [
    'admin.events',
    'admin.hats',
    'admin.libraries',
    'admin.log',
    'admin.plugins',
    'admin.privatePlaylists',
    'admin.scans',
    'admin.serverDiagnostics',
    'admin.settings',
    'admin.users',
  ];
}

export function userPayload(
  { createdAt, lastLoginAt, lastAccessAt, ...user }: User,
) {
  return {
    ...user,
    rights: rightsForRole(user.role),
    createdAtMs: instantMs(createdAt),
    lastLoginAtMs: instantMs(lastLoginAt),
    lastAccessAtMs: instantMs(lastAccessAt),
  };
}

function meAccount(user: User, admin: boolean) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    email: user.email,
    role: user.role,
    rights: rightsForRole(admin ? 'admin' : 'user'),
    lastLoginAtMs: instantMs(user.lastLoginAt),
  };
}

export function me(user: User, session: Pick<Session, 'id' | 'deviceName'>) {
  return {
    ...meAccount(user, user.role === 'admin'),
    auth: { kind: 'session' as const, sessionId: session.id },
    session: { id: session.id, deviceName: session.deviceName },
  };
}

function apiKeyMe(
  user: User,
  apiKeyId: string,
  level: ApiKeyLevel,
  admin: boolean,
) {
  return {
    ...meAccount(user, admin),
    auth: { kind: 'apiKey' as const, apiKeyId, level },
    session: null,
  };
}

export async function current(context: HatContext) {
  const { auth, user } = context.state;
  if (auth.kind === 'apiKey') {
    return {
      me: apiKeyMe(
        user,
        auth.apiKeyId,
        auth.effectiveLevel,
        isEffectiveAdmin(context),
      ),
    };
  }
  const sessions = await core(() => context.app.sessions.list(user.id));
  const session = sessions.find((item) => item.id === auth.sessionId);
  if (!session) {
    // A concurrent revocation may happen after the authentication middleware.
    fail(401, 'unauthenticated', 'Sign in required');
  }
  return { me: me(user, session) };
}
export async function cookie(
  request: HatRequest,
  context: HatContext,
  key = '',
) {
  const maxAge = key
    ? Number(await context.app.state.getTyped('melofon.cookieMaxAgeSeconds'))
    : 0;
  const secure = await context.app.publicAddress.secure(request._raw)
    ? '; Secure'
    : '';
  const path = await context.app.publicAddress.prefix() || '/';
  return `melofon_session=${key}; HttpOnly; SameSite=Strict; Path=${path}; Max-Age=${maxAge}${secure}`;
}
export function sessionList(rows: Session[], currentId: string) {
  const sessions = rows.map((
    { id, deviceName, userAgent, createdAt, lastUsedAt },
  ) => ({
    id,
    deviceName,
    userAgent,
    createdAtMs: instantMs(createdAt),
    lastUsedAtMs: instantMs(lastUsedAt),
    isCurrent: id === currentId,
  }));
  return { sessions, ...onePage(sessions) };
}
