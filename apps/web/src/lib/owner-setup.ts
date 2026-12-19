// Read and erase the private fragment before analytics, error reporting or routing is set up.
let ownerSetup = (() => {
  if (window.location.pathname !== '/sign-in') return;
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const otp = fragment.get('setupToken');
  if (otp === null) return;
  history.replaceState(history.state, '', window.location.pathname + window.location.search);
  const email = fragment.get('setupEmail');
  if (email && /^[a-f0-9]{64}$/.test(otp)) return { email, otp };
})();

export const readOwnerSetup = () => ownerSetup;
export function clearOwnerSetup() {
  ownerSetup = undefined;
}
