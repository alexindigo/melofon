// layers/opensubsonic/rest/10-auth.ts — the common protocol for every /rest/…
// route: one ordered decision. First the response format and operation are
// resolved once (JSONP callback errors render as plain JSON before anything
// else); exact public capability discovery then returns; otherwise login
// mechanism conflicts (43), missing fields (10), client version (20/30),
// and verification through app.user (40) or app.apiKeys (44, then scope 50).
// `p` is clear or `enc:`+hex; `t`+`s` is the md5
// token. Values are the first (form, then query) value; an empty one is
// absent. Errors ride HTTP 200. Success sets context.state.user.
import { fail } from '#opensubsonic/envelope.ts';
import {
  classifyCredentials,
  winningValue,
} from '#opensubsonic/credentials.ts';
import { hexDecode, params } from '#opensubsonic/params.ts';
import {
  checkVersion,
  operationName,
  resolveFormat,
} from '#opensubsonic/protocol.ts';
import {
  API_KEY_DENIED,
  apiKeyAllowsOperation,
  INVALID_API_KEY,
} from '#opensubsonic/scopes.ts';
import type { HatContext, HatRequest } from '#opensubsonic/types.ts';

// Subsonic POSTs are small form bodies — the middleware reads them.
export const disableStreaming = true;

export default async function (request: HatRequest, context: HatContext) {
  const p = await params(request);
  context.state.params = p;
  // The facade has already stripped force/mount prefixes. The operation is
  // the complete repathed name, not a prefix or the caller's external URL.
  const pathname = new URL(request._raw.url).pathname;
  const operation = operationName(pathname, request.params.ext);
  context.state.operation = operation;
  const format = await resolveFormat(p, (key) => context.app.state.get(key));
  if ('error' in format) {
    context.state.format = { type: 'json' };
    return format.error === 'missing-callback'
      ? fail(context, 10, 'Required parameter is missing')
      : fail(context, 0, 'invalid callback parameter');
  }
  context.state.format = format;
  // Params and format still precede this exception, so form precedence and
  // rendering are identical for public discovery.
  if (
    (request.method === 'GET' || request.method === 'POST') &&
    (pathname === '/getOpenSubsonicExtensions' ||
      pathname === '/getOpenSubsonicExtensions.view')
  ) return;
  const credentials = classifyCredentials({
    u: winningValue(p, 'u'),
    p: winningValue(p, 'p'),
    t: winningValue(p, 't'),
    s: winningValue(p, 's'),
    apiKey: winningValue(p, 'apiKey'),
  });
  if (credentials.kind === 'conflict') {
    return fail(
      context,
      43,
      'Multiple conflicting authentication mechanisms provided.',
    );
  }
  const version = winningValue(p, 'v');
  if (
    credentials.kind === 'missing' || version === null ||
    winningValue(p, 'c') === null
  ) {
    return fail(context, 10, 'Required parameter is missing');
  }
  switch (checkVersion(version)) {
    case 'client-old':
      return fail(
        context,
        20,
        'Incompatible Subsonic REST protocol version. Client must upgrade.',
      );
    case 'server-old':
      return fail(
        context,
        30,
        'Incompatible Subsonic REST protocol version. Server must upgrade.',
      );
  }
  if (credentials.kind === 'apiKey') {
    const auth = await context.app.apiKeys.authenticate(credentials.apiKey);
    if (auth === null) return fail(context, 44, INVALID_API_KEY);
    if (!apiKeyAllowsOperation(auth.effectiveLevel, operation)) {
      return fail(context, 50, API_KEY_DENIED);
    }
    context.state.user = auth.user;
    context.state.apiKey = auth.apiKey;
    context.state.effectiveLevel = auth.effectiveLevel;
    return;
  }
  let user = null;
  if (credentials.kind === 'password') {
    let password = credentials.password;
    if (password.startsWith('enc:')) {
      try {
        password = hexDecode(password.slice(4));
      } catch {
        return fail(context, 40, 'Wrong username or password');
      }
    }
    user = await context.app.user.auth(credentials.username, password);
  } else {
    user = await context.app.user.authMd5(
      credentials.username,
      credentials.token,
      credentials.salt,
    );
  }
  if (user === null) {
    return fail(context, 40, 'Wrong username or password');
  }
  context.state.user = user;
}
