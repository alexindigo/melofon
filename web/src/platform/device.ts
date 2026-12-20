/** An account-visible label, not a fingerprint or a device identifier. */
export function deviceName(userAgent: string): string {
  if (/\b(?:Edg|EdgA|EdgiOS)\//.test(userAgent)) return 'Edge browser';
  if (/\b(?:Firefox|FxiOS)\//.test(userAgent)) return 'Firefox browser';
  if (/\b(?:Chrome|Chromium|CriOS)\//.test(userAgent)) {
    return 'Chromium browser';
  }
  if (/\bSafari\//.test(userAgent)) return 'Safari browser';
  return 'Web browser';
}
