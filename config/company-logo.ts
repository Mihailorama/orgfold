export function storageHttpsOrigin(endpoint: string) {
  const url = URL.parse(endpoint);
  if (url?.protocol === 'https:' && !url.hostname.includes('*')) return url.origin;
}

/** ORGFOLD-98: a public asset on the deployment's existing storage origin. */
export function companyLogoUrl(
  value: string | undefined,
  storageOrigin: string | undefined,
  appUrl: string | undefined,
) {
  if (!value || !storageOrigin || /[\s$?#]/.test(value)) return undefined;
  const url = URL.parse(value);
  if (
    url?.protocol !== 'https:' ||
    url.username ||
    url.password ||
    storageHttpsOrigin(value) !== storageOrigin ||
    (appUrl && url.origin === URL.parse(appUrl)?.origin) ||
    url.pathname === '/'
  ) {
    return undefined;
  }
  return url.href;
}
