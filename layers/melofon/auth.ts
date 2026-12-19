import type { HatContext, HatRequest } from './types.ts';
import { core, fail } from './errors.ts';

export function bearer(request: HatRequest): string | null {
  return request.headers.get('authorization')?.match(/^Bearer ([^\s]+)$/i)
    ?.[1] ?? null;
}

export function requestCredential(request: HatRequest) {
  // An explicit Authorization header takes precedence; never fall back to a
  // cookie when the caller supplied an invalid/unsupported credential.
  if (request.headers.has('authorization')) {
    const key = bearer(request);
    return key === null ? null : {
      kind: key.startsWith('mfk_') ? 'apiKey' as const : 'session' as const,
      key,
    };
  }
  const key = (request.headers.get('cookie') ?? '').split(';')
    .map((part) => part.trim()).find((part) =>
      part.startsWith('melofon_session=')
    )
    ?.slice('melofon_session='.length);
  return key ? { kind: 'session' as const, key } : null;
}

export async function authenticateCredential(
  app: HatContext['app'],
  credential: NonNullable<ReturnType<typeof requestCredential>>,
  options?: { touch?: boolean },
) {
  if (credential.kind === 'apiKey') {
    const result = await app.apiKeys.authenticate(credential.key, options);
    return result
      ? {
        user: result.user,
        auth: {
          kind: 'apiKey' as const,
          apiKeyId: result.apiKey.id,
          apiKeyName: result.apiKey.name,
          level: result.apiKey.level,
          effectiveLevel: result.effectiveLevel,
        },
        expiresAtMs: result.apiKey.expiresAtMs,
      }
      : null;
  }
  const result = await app.sessions.authenticate(credential.key, options);
  return result
    ? {
      user: result.user,
      auth: { kind: 'session' as const, sessionId: result.sessionId },
      expiresAtMs: null,
    }
    : null;
}

export function effectiveAdmin(
  user: HatContext['state']['user'],
  auth: HatContext['state']['auth'],
) {
  return user.role === 'admin' &&
    (auth.kind === 'session' || auth.effectiveLevel === 'admin');
}

export function isEffectiveAdmin(context: HatContext): boolean {
  return effectiveAdmin(context.state.user, context.state.auth);
}

export function requireSession(context: HatContext): string {
  const auth = context.state.auth;
  if (auth.kind !== 'session') {
    fail(403, 'forbidden', 'Session authentication required');
  }
  return auth.sessionId;
}

export async function credentialLabel(context: HatContext): Promise<string> {
  const auth = context.state.auth;
  if (auth.kind === 'apiKey') return auth.apiKeyName;
  const sessions = await core(() =>
    context.app.sessions.list(context.state.user.id)
  );
  const session = sessions.find(({ id }) => id === auth.sessionId);
  if (!session) fail(401, 'unauthenticated', 'Sign in required');
  return session.deviceName;
}

export default async function auth(request: HatRequest, context: HatContext) {
  const credential = requestCredential(request);
  const authenticated = credential
    ? await core(() => authenticateCredential(context.app, credential))
    : null;
  if (!authenticated) fail(401, 'unauthenticated', 'Sign in required');
  const { auth, user } = authenticated;
  if (
    auth.kind === 'apiKey' && auth.effectiveLevel === 'readonly' &&
    request.method !== 'GET' && request.method !== 'HEAD'
  ) {
    fail(403, 'forbidden', 'API key is read-only');
  }
  context.state.user = user;
  context.state.auth = auth;
  context.state.sessionId = auth.kind === 'session' ? auth.sessionId : null;
  await core(() => context.app.users.noteAccess(user.id));
}
