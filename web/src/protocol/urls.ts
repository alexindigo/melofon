export function apiUrl(baseUri: string, path: string): URL {
  const root = new URL('api/v1/', baseUri);
  const url = new URL(path.replace(/^\//, ''), root);
  if (
    url.origin !== root.origin || !url.pathname.startsWith(root.pathname) ||
    url.href.includes('#')
  ) {
    throw new TypeError('Expected a path within the native API');
  }
  return url;
}

export function wsUrl(baseUri: string, path: string): URL {
  const url = apiUrl(baseUri, path);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url;
}

export function resolveMediaUrl(responseUrl: string, opaqueUrl: string): URL {
  return new URL(opaqueUrl, responseUrl);
}
