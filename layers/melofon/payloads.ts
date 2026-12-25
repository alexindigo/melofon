import type { HatContext, HatRequest, Session, User } from './types.ts';
import type { User as AccountPayload } from '#protocol/admin.ts';
import type { Sent } from '#protocol/compatibility.ts';
import type * as wire from '#protocol/types.ts';
import { core, fail } from './errors.ts';
import { onePage } from './list.ts';
import { instantMs } from './time.ts';

// Report the native API's existing role checks; this does not authorize requests.
export function rightsForRole(role: User['role']): wire.ApiRight[] {
  if (role !== 'admin') return [];
  return [
    'admin.events',
    'admin.hats',
    'admin.libraries',
    'admin.log',
    'admin.plugins',
    'admin.privatePlaylists',
    'admin.proposals',
    'admin.scans',
    'admin.serverDiagnostics',
    'admin.settings',
    'admin.users',
  ];
}

export function userPayload(
  { createdAt, lastLoginAt, lastAccessAt, ...user }: User,
): Sent<AccountPayload> {
  return {
    ...user,
    rights: rightsForRole(user.role),
    createdAtMs: instantMs(createdAt),
    lastLoginAtMs: instantMs(lastLoginAt),
    lastAccessAtMs: instantMs(lastAccessAt),
  };
}

export function me(
  user: User,
  session: Pick<Session, 'id' | 'deviceName'>,
): Sent<wire.Me> & { auth: { kind: 'session'; sessionId: string } } {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    email: user.email,
    role: user.role,
    rights: rightsForRole(user.role),
    lastLoginAtMs: instantMs(user.lastLoginAt),
    auth: { kind: 'session', sessionId: session.id },
    session: { id: session.id, deviceName: session.deviceName },
  };
}
export async function current(
  context: HatContext,
): Promise<{ me: Sent<wire.Me> }> {
  const sessions = await core(() =>
    context.app.sessions.list(context.state.user.id)
  );
  const session = sessions.find((item) => item.id === context.state.sessionId);
  if (!session) {
    // A concurrent revocation may happen after the authentication middleware.
    fail(401, 'unauthenticated', 'Sign in required');
  }
  return { me: me(context.state.user, session) };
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
export function sessionList(
  rows: Session[],
  currentId: string,
): Sent<wire.SessionList> {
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
