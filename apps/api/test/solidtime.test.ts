import { expect, it, vi } from 'vitest';
import { solidtimeReady, solidtimeReport } from '../src/solidtime.ts';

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

it('reads completed time by client and project, with bounded same-origin name lookups', async () => {
  const org = 'faaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const client = 'fbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb';
  const project = 'fccccccc-cccc-4ccc-accc-cccccccccccc';
  const origin = 'https://time.example.test';
  const prefix = `/api/v1/organizations/${org}`;
  let directoryUnavailable = false;
  const fetch = vi.fn(async (url: URL) => {
    expect(url.origin).toBe(origin);
    switch (url.pathname) {
      case `${prefix}/time-entries/aggregate`:
        expect(Object.fromEntries(url.searchParams)).toEqual({
          group: 'client',
          sub_group: 'project',
          active: 'false',
          start: '2026-10-29T00:00:00Z',
          end: '2026-11-28T00:00:00Z',
        });
        return Response.json({
          data: {
            seconds: 5400,
            cost: 1234,
            grouped_data: [
              { key: client, seconds: 3600, grouped_data: [{ key: project, seconds: 3600 }] },
              { key: null, seconds: 1800, grouped_data: [{ key: null, seconds: 1800 }] },
            ],
          },
        });
      case `${prefix}/clients`:
        if (directoryUnavailable) return new Response('unavailable', { status: 503 });
        return url.searchParams.get('page') === '1'
          ? Response.json({ data: [], links: { next: 'https://untrusted.example/page/2' } })
          : Response.json({ data: [{ id: client, name: 'Customer' }], links: { next: null } });
      case `${prefix}/projects`:
        return Response.json({ data: [{ id: project, name: 'Launch' }], links: { next: null } });
      default:
        throw Error('unexpected endpoint');
    }
  });
  vi.stubGlobal('fetch', fetch);
  try {
    const read = (id: string) =>
      solidtimeReport(origin, 'fixture.key', id, new Date('2026-11-28T14:00:00Z'));
    expect(await read('unconfigured')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(await read(org)).toEqual({
      start: '2026-10-29T00:00:00Z',
      end: '2026-11-28T00:00:00Z',
      seconds: 5400,
      hours: 1.5,
      clients: [
        {
          id: client,
          name: 'Customer',
          seconds: 3600,
          hours: 1,
          projects: [{ id: project, name: 'Launch', seconds: 3600, hours: 1 }],
        },
        {
          id: null,
          name: null,
          seconds: 1800,
          hours: 0.5,
          projects: [{ id: null, name: null, seconds: 1800, hours: 0.5 }],
        },
      ],
    });
    expect(fetch).toHaveBeenCalledTimes(4);
    directoryUnavailable = true;
    await expect(read(org)).resolves.toMatchObject({
      seconds: 5400,
      clients: [
        { id: client, name: null, seconds: 3600 },
        { id: null, seconds: 1800 },
      ],
    });
    fetch.mockResolvedValueOnce(new Response('not authorized', { status: 403 }));
    await expect(read(org)).rejects.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
});
