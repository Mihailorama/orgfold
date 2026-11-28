import { pathToFileURL } from 'node:url';

/** ORGFOLD-99: read-only verification of the connected Solidtime credentials. */
export async function solidtimeReady(origin: string | undefined, token: string | undefined) {
  if (!origin || !token) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.username || url.password) return false;
    const response = await fetch(new URL('/api/v1/users/me', url), {
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    await response.body?.cancel();
    return (
      response.status === 200 &&
      /^application\/json\b/i.test(response.headers.get('content-type') ?? '')
    );
  } catch {
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!(await solidtimeReady(process.env.SOLIDTIME_URL, process.env.SOLIDTIME_API_TOKEN))) {
    console.error('Solidtime did not accept the configured API connection');
    process.exitCode = 1;
  }
}
