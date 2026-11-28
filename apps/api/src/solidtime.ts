import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

export const SolidtimeId = z.uuid().transform((id) => id.toLowerCase());
const named = z.object({ id: SolidtimeId, name: z.string() });
const group = z.object({ key: SolidtimeId.nullable(), seconds: z.int().nonnegative() });
const aggregate = z.object({
  data: z.object({
    seconds: z.int().nonnegative(),
    grouped_data: z.array(group.extend({ grouped_data: z.array(group).nullable() })).nullable(),
  }),
});
const namePage = z.object({
  data: z.array(named),
  links: z.object({ next: z.string().nullable() }),
});
const installedOrigin = 'http://solidtime:8000';

export async function installedSolidtimeReady() {
  const response = await fetch(`${installedOrigin}/health-check/up`, {
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error('Solidtime is unavailable');
}

const reportRow = named.extend({
  id: z.uuid().nullable(),
  name: z.string().nullable(),
  seconds: z.int().nonnegative(),
  hours: z.number().nonnegative(),
});
export const SolidtimeReport = z.object({
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  seconds: z.int().nonnegative(),
  hours: z.number().nonnegative(),
  crmConfigurationInvalid: z.literal(true).optional(),
  clients: z.array(
    reportRow.extend({
      projects: z.array(reportRow),
      crm: z.object({ companyId: z.uuid(), revision: z.hex().length(64) }).optional(),
    }),
  ),
});
type TimeReport = z.infer<typeof SolidtimeReport>;

export function solidtimeCrmCompanies(raw: string | undefined): Record<string, string> | null {
  if (!raw) return {};
  try {
    const entries = Object.entries(z.record(z.uuid(), z.uuid()).parse(JSON.parse(raw)));
    const companies = Object.fromEntries(
      entries.map(([client, company]) => [client.toLowerCase(), company.toLowerCase()]),
    );
    return Object.keys(companies).length === entries.length ? companies : null;
  } catch {
    return null;
  }
}

/** ORGFOLD-99: create the exact snapshot shown for approval. Scope it to a single CRM company. */
export function solidtimeCrmNote(
  report: TimeReport,
  client: TimeReport['clients'][number],
  companyId: string,
) {
  const plain = (label: string) =>
    label.replace(/\s+/g, ' ').replace(/[!"#$%&'()*+,./:;<=>?@[\\\]^_`{|}~-]/g, '\\$&');
  const projects = client.projects.toSorted((a, b) => (a.id ?? '').localeCompare(b.id ?? ''));
  const title = 'Solidtime hours snapshot';
  const body = [
    `Period in UTC: ${report.start.slice(0, 10)} to before ${report.end.slice(0, 10)}`,
    `Client: ${plain(client.name ?? `Unlisted client (${client.id})`)}`,
    `Total: ${client.hours.toFixed(2)} h`,
    '',
    ...projects.map(
      (project) =>
        `- ${plain(project.name ?? (project.id ? `Unlisted project (${project.id})` : 'No project'))}: ${project.hours.toFixed(2)} h`,
    ),
  ].join('\n');
  const note = { companyId, title, body };
  const revision = createHash('sha256')
    .update(JSON.stringify([note, report.start, report.end, client.id, client.seconds, projects]))
    .digest('hex');
  return { note, revision };
}

function httpsOrigin(origin: string | undefined) {
  const url = origin ? URL.parse(origin) : null;
  return url?.protocol === 'https:' && !url.username && !url.password ? url : null;
}

export function hasSolidtimeReport(
  origin: string | undefined,
  token: string | undefined,
  orgId: string | undefined,
  installed = false,
) {
  return Boolean((installed || httpsOrigin(origin)) && token && z.uuid().safeParse(orgId).success);
}

/** ORGFOLD-99: read-only verification of the connected Solidtime credentials. */
export async function solidtimeReady(origin: string | undefined, token: string | undefined) {
  if (!origin || !token) return false;
  try {
    const url = httpsOrigin(origin);
    if (!url) return false;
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

/** ORGFOLD-99: completed entries started in the last 30 complete UTC days. */
export async function solidtimeReport(
  origin: string | undefined,
  token: string | undefined,
  orgId: string | undefined,
  now = new Date(),
  installed = false,
): Promise<z.infer<typeof SolidtimeReport> | null> {
  const url = installed ? new URL(installedOrigin) : httpsOrigin(origin);
  if (!url || !token || !z.uuid().safeParse(orgId).success) return null;

  const endDay = new Date(now);
  endDay.setUTCHours(0, 0, 0, 0);
  const startDay = new Date(endDay);
  startDay.setUTCDate(startDay.getUTCDate() - 30);
  const timestamp = (d: Date) => d.toISOString().replace('.000Z', 'Z');
  const start = timestamp(startDay);
  const end = timestamp(endDay);
  const prefix = `/api/v1/organizations/${orgId}`;
  const get = async (path: string, query: Record<string, string>, signal: AbortSignal) => {
    const target = new URL(prefix + path, url);
    target.search = new URLSearchParams(query).toString();
    const response = await fetch(target, {
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Solidtime report request failed');
    }
    return response.json() as Promise<unknown>;
  };
  const getNames = async (path: string, ids: Set<string>) => {
    const names = new Map<string, string>();
    const signal = AbortSignal.timeout(3000);
    for (let page = 1; ids.size && page <= 50; page++) {
      const batch = await get(path, { page: String(page) }, signal)
        .then((result) => namePage.parse(result))
        .catch(() => null);
      if (!batch) break;
      for (const { id, name } of batch.data) {
        if (ids.delete(id)) names.set(id, name);
      }
      if (!batch.links.next) break;
    }
    return names;
  };

  const { data } = aggregate.parse(
    await get(
      '/time-entries/aggregate',
      { group: 'client', sub_group: 'project', active: 'false', start, end },
      AbortSignal.timeout(5000),
    ),
  );
  const clients = data.grouped_data ?? [];
  const ids = (rows: z.infer<typeof group>[]) =>
    new Set(rows.flatMap(({ key }) => (key ? [key] : [])));
  const [clientNames, projectNames] = await Promise.all([
    getNames('/clients', ids(clients)),
    getNames('/projects', ids(clients.flatMap((client) => client.grouped_data ?? []))),
  ]);
  const hours = (seconds: number) => Math.round(seconds / 36) / 100;
  const row = ({ key, seconds }: z.infer<typeof group>, names: Map<string, string>) => ({
    id: key,
    name: key ? (names.get(key) ?? null) : null,
    seconds,
    hours: hours(seconds),
  });
  return {
    start,
    end,
    seconds: data.seconds,
    hours: hours(data.seconds),
    clients: clients.map((client) => ({
      ...row(client, clientNames),
      projects: (client.grouped_data ?? []).map((project) => row(project, projectNames)),
    })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!(await solidtimeReady(process.env.SOLIDTIME_URL, process.env.SOLIDTIME_API_TOKEN))) {
    console.error('Solidtime did not accept the configured API connection');
    process.exitCode = 1;
  }
}
