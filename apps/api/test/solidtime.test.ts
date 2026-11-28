import { expect, it, vi } from 'vitest';
import { solidtimeReady } from '../src/solidtime.ts';

it('checks the connected account over HTTPS and rejects redirects and invalid credentials', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  try {
    const token = 'fixture.solidtime.token';
    expect(await solidtimeReady('http://time.example.test', token)).toBe(false);
    expect(await solidtimeReady('https://user@time.example.test', token)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();

    fetch.mockResolvedValueOnce(Response.json({ data: { id: 'fixture' } }));
    expect(await solidtimeReady('https://time.example.test', token)).toBe(true);
    expect(fetch).toHaveBeenCalledWith(new URL('https://time.example.test/api/v1/users/me'), {
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });

    fetch.mockResolvedValueOnce(new Response('denied', { status: 401 }));
    expect(await solidtimeReady('https://time.example.test', token)).toBe(false);
    fetch.mockRejectedValueOnce(new TypeError('unexpected redirect'));
    expect(await solidtimeReady('https://time.example.test', token)).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});
