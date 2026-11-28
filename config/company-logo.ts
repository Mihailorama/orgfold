/** ORGFOLD-98: a public asset on the deployment's existing storage origin. */
export function companyLogoUrl(value: string | undefined, storageOrigin: string | undefined) {
  if (!value || !storageOrigin || /[\s$?#]/.test(value)) return undefined;
  const url = URL.parse(value);
  if (
    url?.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.origin !== storageOrigin ||
    url.pathname === '/'
  ) {
    return undefined;
  }
  return url.href;
}
