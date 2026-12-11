export function privateJsonCache({ headers }: { headers: Headers }): void {
  const mediaType = headers.get('content-type')?.split(';', 1)[0].trim()
    .toLowerCase();
  if (mediaType !== 'application/json') return;

  const policy = headers.get('cache-control');
  // Upgrade the native handlers' existing bare no-store directives, too.
  if (policy === null || policy === 'no-store') {
    headers.set('cache-control', 'private, no-store');
  }
}

export default function cacheControl() {
  return privateJsonCache;
}
