// Operator console, Stack page (docs/admin.md "Stack"): every component of the company's stack
// with how it runs and whether it answers now. Changes run on the admin's machine
// (`pnpm run infra -- add <id>`, or `apply <id>` for a plan made and approved here), which shows
// the plan and changes nothing until approved.
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Copy, ExternalLink, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { BrandMark } from '@/components/patterns/brand-mark';
import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { PageContainer, PageHeader } from '@/components/patterns/page-header';
import { QueryView } from '@/components/patterns/states';
import { type StaffWorkspace, StaffWorkspaceList } from '@/components/staff-workspace-list';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { api } from '@/lib/api';
import { authClient } from '@/lib/auth';
import { useFlag } from '@/lib/flags';
import { cn } from '@/lib/utils';
import { Section } from '@/pages/admin';
import { ModelSection, useAi } from '@/pages/admin-ai';

type Mode = 'install' | 'connect' | 'skip';
type Status = 'up' | 'down' | 'unchecked';
type Group = 'app' | 'base' | 'product' | 'coding' | 'tools';
type Component = {
  id: string;
  title: string;
  group: Group;
  description: string;
  modes: Mode[];
  mode: Mode | null;
  url: string | null;
  ramMiB: number | null;
  requires: Record<string, string[]>;
  status: Status;
  offers: Offer[];
};
/** A service with a free or cheap tier to connect (config/components.json `offers`). */
type Offer = { name: string; url: string; free: string; checked: string };
type Plan = {
  id: string;
  revision: string;
  request: string;
  status: 'drafting' | 'ready' | 'failed' | 'off' | 'approved' | 'applying' | 'applied';
  reply: string | null;
  actions: { component: string; mode: Mode; fields: Field[]; offers: Offer[] }[];
  current: boolean;
  createdAt: string;
};
/** What a `connect` asks for; `entered` is the saved value, or a secret's last 4 characters. */
type Field = {
  key: string;
  label: string;
  secret: boolean;
  default: string | null;
  entered: string | null;
};
type OrganizationIntegration = {
  id: string;
  title: string;
  description: string;
  setup: '/settings/webhooks';
};
type Stack = {
  profile: { name: string; address: string; mailFrom: string | null; paymentsConnected: boolean };
  reported: boolean;
  releaseVersion?: string | null;
  backupsConfigured: boolean;
  checkedAt: string;
  components: Component[];
  organizationIntegrations?: OrganizationIntegration[];
  solidtimeReportConfigured?: boolean;
  staffWorkspaces?: StaffWorkspace[];
};

const GROUPS: [Group, string][] = [
  ['app', 'Application'],
  ['base', 'Base'],
  ['product', 'Product tools'],
  ['tools', 'Team tools'],
];
const MODE: Record<Mode, string> = {
  install: 'On this server',
  connect: 'Connected',
  skip: 'Not added',
};
const STATUS: Record<Status, { label: string; dot: string }> = {
  up: { label: 'Running', dot: 'bg-success' },
  down: { label: 'Not answering', dot: 'bg-destructive' },
  unchecked: { label: 'Not checked here', dot: 'bg-muted-foreground' },
};

const gib = (mib: number) => `${(mib / 1024).toFixed(1)} GiB`;
const inUse = (c: Component) => c.mode === 'install' || c.mode === 'connect';

export function AdminStackPage() {
  const stack = useQuery({
    queryKey: ['admin', 'stack'],
    queryFn: () => api<Stack>('/api/admin/stack'),
    refetchInterval: 60_000,
  });

  return (
    <PageContainer>
      <PageHeader
        title="Stack"
        description="What runs for the company, and whether it answers now."
        actions={
          <>
            {stack.data && (
              <span className="text-sm text-muted-foreground">
                Checked at{' '}
                {new Date(stack.data.checkedAt).toLocaleTimeString(undefined, {
                  timeStyle: 'short',
                })}
              </span>
            )}
            <Button variant="outline" onClick={() => stack.refetch()} disabled={stack.isFetching}>
              <RefreshCw className={cn(stack.isFetching && 'animate-spin')} /> Check again
            </Button>
          </>
        }
      />
      <QueryView query={stack} errorTitle="Could not load the stack">
        {(s) => <StackBody stack={s} />}
      </QueryView>
    </PageContainer>
  );
}

function StackBody({ stack }: { stack: Stack }) {
  const [focusedPlan, setFocusedPlan] = useState<string>();
  const used = stack.components.filter(inUse);
  const consoles = stack.components.filter((c) => c.group === 'coding');
  const free = stack.components.filter((c) => !inUse(c) && c.group !== 'coding');
  const count = (st: Status) => used.filter((c) => c.status === st).length;
  const ram = used.reduce((sum, c) => sum + (c.mode === 'install' ? (c.ramMiB ?? 0) : 0), 0);
  const titleOf = (id: string) => stack.components.find((c) => c.id === id)?.title ?? id;

  return (
    <>
      {!stack.reported && (
        <Alert>
          <AlertTitle>This server has not reported its components yet</AlertTitle>
          <AlertDescription>
            Run pnpm run infra -- production from the machine you set up the servers from: it
            records how each component runs, and also deploys the newest release. Run pnpm run infra
            -- plan production first to see what it changes.
          </AlertDescription>
        </Alert>
      )}

      {stack.reported && (
        <dl className="flex flex-wrap gap-x-8 gap-y-2 text-sm" aria-label="Summary">
          {(['up', 'down', 'unchecked'] as const).map((st) => (
            <div key={st} className="flex items-center gap-2">
              <span className={cn('size-2 rounded-full', STATUS[st].dot)} aria-hidden />
              <dt className="text-muted-foreground">{STATUS[st].label}</dt>
              <dd className="font-medium tabular-nums">{count(st)}</dd>
            </div>
          ))}
          <div className="flex items-center gap-2">
            <dt className="text-muted-foreground">Memory reserved on the server</dt>
            <dd className="font-medium tabular-nums">{gib(ram)}</dd>
          </div>
        </dl>
      )}
      {stack.reported && (
        <p className="text-sm text-muted-foreground">
          Each check gives up after 3 seconds. Mail and services connected from outside are not
          reachable from here: pnpm run infra -- verify checks them and explains a failure.
        </p>
      )}

      <Section
        title="Company"
        description="Settings for this Orgfold installation. Change them with pnpm run infra."
      >
        <dl className="grid gap-4 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-muted-foreground">Name</dt>
            <dd className="mt-1">
              <BrandMark fallbackName={stack.profile.name} />
            </dd>
          </div>
          <Fact label="Address" value={stack.profile.address} />
          <Fact label="Mail sender" value={stack.profile.mailFrom ?? 'Not set'} />
        </dl>
      </Section>

      {stack.reported && <SetupChecklist profile={stack.profile} />}
      <StackRelease version={stack.releaseVersion} />
      {stack.backupsConfigured && (
        <section aria-label="Backups">
          <Section
            title="Backups"
            description="Run these commands from the checkout you use to manage this server. Add your environment name for a non-production installation."
          >
            <div className="space-y-4">
              <div className="space-y-2">
                <p className="text-sm">Back up Postgres and the application's object storage.</p>
                <Command command="pnpm run infra -- backup" wrap />
              </div>
              <div className="space-y-2">
                <p className="text-sm">Restore Postgres to a temporary instance and verify it.</p>
                <Command command="pnpm run infra -- verify-backup" wrap />
              </div>
            </div>
          </Section>
        </section>
      )}
      {stack.organizationIntegrations?.length ? (
        <OrganizationIntegrations integrations={stack.organizationIntegrations} />
      ) : null}
      {used.some(({ id }) => id === 'solidtime') && (
        <SolidtimeHours configured={stack.solidtimeReportConfigured === true} />
      )}
      <ModelBlock />
      {stack.staffWorkspaces?.length ? (
        <Section
          title="Staff workspace access"
          description="Project permissions configured for each seat."
        >
          <StaffWorkspaceList workspaces={stack.staffWorkspaces} />
        </Section>
      ) : null}
      {stack.reported && (
        <PlanSection
          components={stack.components}
          focusedPlan={focusedPlan}
          onPlanCreated={setFocusedPlan}
        />
      )}

      {stack.reported &&
        GROUPS.map(([g, label]) => {
          const rows = used.filter((c) => c.group === g);
          return rows.length ? (
            <section key={g} className="space-y-3" aria-labelledby={`stack-${g}`}>
              <h2 id={`stack-${g}`} className="text-lg font-semibold">
                {label}
              </h2>
              <Rows
                rows={rows}
                titleOf={titleOf}
                reported={stack.reported}
                onPlanCreated={setFocusedPlan}
              />
            </section>
          ) : null;
        })}

      <TeamToolAccess />
      {consoles.length > 0 && (
        <section className="space-y-3" aria-labelledby="stack-coding">
          <h2 id="stack-coding" className="text-lg font-semibold">
            Coding-agent consoles
          </h2>
          <p className="text-sm text-muted-foreground">
            Each console shares its projects and agent logins with everyone who can open it.
          </p>
          <Rows
            rows={consoles}
            titleOf={titleOf}
            reported={stack.reported}
            onPlanCreated={setFocusedPlan}
          />
        </section>
      )}

      {free.length > 0 && (
        <section className="space-y-3" aria-labelledby="stack-add">
          <div className="space-y-1">
            <h2 id="stack-add" className="text-lg font-semibold">
              {stack.reported ? 'Add to the stack' : 'Catalog'}
            </h2>
            <p className="text-sm text-muted-foreground">
              Install a tool on this server, or connect the one the company already uses.
            </p>
          </div>
          <Rows
            rows={free}
            titleOf={titleOf}
            reported={stack.reported}
            onPlanCreated={setFocusedPlan}
          />
        </section>
      )}
    </>
  );
}

type ToolRole = 'member' | 'admin';
type TeamAccess = {
  operator: boolean;
  tools: {
    id: string;
    name: string;
    connected: boolean;
    roles: ToolRole[];
    role: ToolRole | null;
  }[];
};
type Person = { id: string; email: string; name: string };

function TeamToolAccess() {
  const enabled = useFlag('staff-tool-access');
  const [revoke, setRevoke] = useState<{
    id: string;
    tool: string;
    name: string;
    email: string;
    operator: boolean;
  }>();
  const cache = useQueryClient();
  const [search, setSearch] = useState('');
  const [person, setPerson] = useState<Person>();
  const q = search.trim();
  const people = useQuery({
    queryKey: ['admin', 'stack', 'people', q],
    queryFn: () =>
      api<{ items: Person[] }>(`/api/admin/users?${new URLSearchParams({ q, limit: '10' })}`),
    enabled: q.length >= 2 && !person,
  });
  const access = useQuery({
    queryKey: ['admin', 'stack', 'access', person?.id],
    queryFn: () => api<TeamAccess>(`/api/admin/stack/access/${encodeURIComponent(person!.id)}`),
    enabled: !!person,
  });
  const change = useMutation({
    mutationFn: ({ id, tool, role }: { id: string; tool: string; role: ToolRole | null }) =>
      api(`/api/admin/stack/access/${encodeURIComponent(id)}/${encodeURIComponent(tool)}`, {
        method: 'PUT',
        json: { role },
      }),
    onSuccess: async (_, { id }) => {
      await cache.invalidateQueries({ queryKey: ['admin', 'stack', 'access', id] });
      toast.success('Tool access saved');
    },
    onError: (error) => toast.error(error.message),
  });

  if (!enabled) return null;

  return (
    <Section
      title="Team tool access"
      description="Choose which tools each team member can open. After you revoke access, existing sessions end when the tool expires them."
    >
      <ConfirmDialog
        open={!!revoke}
        onOpenChange={(open) => {
          if (!open) setRevoke(undefined);
        }}
        title={
          revoke?.operator ? `Remove saved ${revoke.name} grant?` : `Revoke ${revoke?.name} access?`
        }
        description={
          <>
            {revoke?.operator
              ? `${revoke.email} keeps operator access. This removes only the saved grant.`
              : `${revoke?.email} will lose access. Existing sessions end when the tool expires them.`}
          </>
        }
        confirmLabel={revoke?.operator ? 'Remove saved grant' : 'Revoke access'}
        onConfirm={() => {
          if (revoke) change.mutate({ id: revoke.id, tool: revoke.tool, role: null });
          setRevoke(undefined);
        }}
      />
      <div className="space-y-3">
        {person ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 break-all text-sm">
                {person.name} ({person.email})
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setPerson(undefined);
                  setSearch('');
                }}
              >
                Change person
              </Button>
            </div>
            <QueryView query={access} errorTitle="Could not load tool access">
              {({ operator, tools }) => (
                <>
                  {operator && (
                    <p className="text-sm text-muted-foreground">
                      Operators have access to all tools. Removing a saved grant affects access only
                      after this person stops being an operator.
                    </p>
                  )}
                  {tools.length ? (
                    <div className="space-y-2">
                      {tools.map((tool) => (
                        <div
                          className="flex flex-wrap items-center justify-between gap-2"
                          key={tool.id}
                        >
                          <Label htmlFor={`tool-access-${tool.id}`}>
                            {tool.name}
                            {!tool.connected && ' (disconnected)'}
                          </Label>
                          <Select
                            value={tool.role ?? 'none'}
                            disabled={change.isPending}
                            onValueChange={(value) => {
                              const role = tool.roles.find((role) => role === value);
                              if (role) change.mutate({ id: person.id, tool: tool.id, role });
                              else
                                setRevoke({
                                  id: person.id,
                                  tool: tool.id,
                                  name: tool.name,
                                  email: person.email,
                                  operator,
                                });
                            }}
                          >
                            <SelectTrigger id={`tool-access-${tool.id}`}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="none">No access</SelectItem>
                              {tool.roles.map((role) => (
                                <SelectItem
                                  key={role}
                                  value={role}
                                  disabled={!tool.connected || operator}
                                >
                                  {role === 'admin' ? 'Admin' : 'Member'}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      ))}
                    </div>
                  ) : (
                    !operator && (
                      <p className="text-sm text-muted-foreground">
                        No connected tools support team access yet.
                      </p>
                    )
                  )}
                </>
              )}
            </QueryView>
          </>
        ) : (
          <>
            <Label htmlFor="stack-access-person">Find a person</Label>
            <Input
              id="stack-access-person"
              placeholder="Search by name or email"
              value={search}
              maxLength={200}
              onChange={(event) => setSearch(event.target.value)}
            />
            {q.length >= 2 && (
              <QueryView query={people} errorTitle="Could not search users">
                {({ items }) =>
                  items.length ? (
                    <ul className="space-y-1">
                      {items.map((item) => (
                        <li key={item.id}>
                          <Button
                            variant="ghost"
                            className="h-auto max-w-full whitespace-normal break-all text-left"
                            onClick={() => setPerson(item)}
                          >
                            {item.name} ({item.email})
                          </Button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-sm text-muted-foreground">No matching users.</p>
                  )
                }
              </QueryView>
            )}
          </>
        )}
      </div>
    </Section>
  );
}

// ORGFOLD-98: the release still goes through the operator's SSH deployment.
function StackRelease({ version }: { version?: string | null }) {
  const [environment, setEnvironment] = useState('');
  const validEnvironment =
    /^[a-z0-9][a-z0-9-]*$/.test(environment) &&
    !['plan', 'add', 'verify', 'apply', 'init-wiki', 'backup', 'verify-backup'].includes(
      environment,
    );
  return (
    <section aria-label="Release">
      <Section
        title="Release"
        description="Review updates from the checkout you use to manage this server."
      >
        <div className="space-y-3 text-sm">
          <p>
            Running release{' '}
            {version ? <code className="break-all">{version}</code> : <span>unreported</span>}
          </p>
          <Dialog>
            <DialogTrigger asChild>
              <Button variant="outline" size="sm">
                Update this installation
              </Button>
            </DialogTrigger>
            <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
              <DialogHeader>
                <DialogTitle>Update this installation</DialogTitle>
                <DialogDescription>
                  Use these commands from the management checkout if it has the installer answers.
                  Check out the intended commit for source builds. For CI-managed deployments, use
                  your release pipeline.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-2">
                <Label htmlFor="release-environment">Deployment environment</Label>
                <Input
                  id="release-environment"
                  value={environment}
                  onChange={(event) => setEnvironment(event.currentTarget.value)}
                  placeholder="staging"
                  autoComplete="off"
                  aria-invalid={environment.length > 0 && !validEnvironment}
                />
              </div>
              {validEnvironment && (
                <div className="space-y-2 text-sm">
                  <p>Review the plan</p>
                  <Command command={`pnpm run infra -- plan ${environment}`} wrap />
                  <p>Apply the update</p>
                  <Command command={`pnpm run infra -- ${environment}`} wrap />
                  <p>Check the updated stack</p>
                  <Command command={`pnpm run infra -- verify ${environment}`} wrap />
                </div>
              )}
            </DialogContent>
          </Dialog>
        </div>
      </Section>
    </section>
  );
}

function OrganizationIntegrations({ integrations }: { integrations: OrganizationIntegration[] }) {
  const organization = authClient.useActiveOrganization();
  const membership = authClient.useActiveMember();
  const session = authClient.useSession();
  const active = organization.data;
  const member = membership.data;
  const activeId = session.data?.session.activeOrganizationId;
  const checking =
    session.isPending ||
    session.isRefetching ||
    (activeId && [organization, membership].some((q) => q.isPending || q.isRefetching));
  const unavailable = session.error || (activeId && (organization.error || membership.error));
  const canConfigure =
    !checking &&
    !unavailable &&
    active &&
    activeId === active.id &&
    member?.organizationId === active.id &&
    member.userId === session.data?.user.id &&
    member.role.split(',').some((role) => ['admin', 'owner'].includes(role.trim()));

  return (
    <section className="space-y-3" aria-labelledby="stack-org-integrations">
      <h2 id="stack-org-integrations" className="text-lg font-semibold">
        Organization integrations
      </h2>
      {checking ? (
        <Skeleton className="h-5 w-32" />
      ) : (
        <p className="text-sm text-muted-foreground">
          {canConfigure ? (
            <>Configure for {active.name}.</>
          ) : unavailable ? (
            'Could not confirm organization access. Reload Stack to try again.'
          ) : (
            <>
              <Link to="/" className="underline">
                Select an organization
              </Link>{' '}
              you administer to configure these integrations.
            </>
          )}
        </p>
      )}
      <Card className="py-0">
        <ul className="divide-y">
          {integrations.map((integration) => (
            <li key={integration.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <Mark title={integration.title} />
              <div className="min-w-0 flex-1 basis-56 space-y-0.5">
                <p className="font-medium">{integration.title}</p>
                <p className="text-sm text-muted-foreground">{integration.description}</p>
              </div>
              {canConfigure && (
                <Button asChild variant="outline" size="sm">
                  <Link to={integration.setup}>Open Webhooks</Link>
                </Button>
              )}
            </li>
          ))}
        </ul>
      </Card>
    </section>
  );
}

type Hours = { id: string | null; name: string | null; hours: number };
type TimeReport = {
  start: string;
  end: string;
  hours: number;
  crmConfigurationInvalid?: true;
  clients: (Hours & { projects: Hours[]; crm?: { companyId: string; revision: string } })[];
};
const hours = (amount: number) =>
  `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(amount)} h`;

function SolidtimeHours({ configured }: { configured: boolean }) {
  const { data: session, isPending } = authClient.useSession();
  if (isPending || !session) return null;
  return <SolidtimeHoursForSession key={session.session.id} configured={configured} />;
}

function SolidtimeHoursForSession({ configured }: { configured: boolean }) {
  const [report, setReport] = useState<TimeReport>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [toPublish, setToPublish] = useState<TimeReport['clients'][number]>();
  const [publishing, setPublishing] = useState(false);
  async function load() {
    setLoading(true);
    setError('');
    setReport(undefined);
    try {
      setReport(await api<TimeReport>('/api/admin/stack/solidtime'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load hours');
    } finally {
      setLoading(false);
    }
  }
  async function publish() {
    if (!report || !toPublish?.id || !toPublish.crm) return;
    setPublishing(true);
    setError('');
    try {
      const { status } = await api<{ status: 'queued' | 'delivered' }>(
        '/api/admin/stack/solidtime/crm',
        {
          method: 'POST',
          json: {
            clientId: toPublish.id,
            revision: toPublish.crm.revision,
            periodEnd: report.end.slice(0, 10),
          },
        },
      );
      toast.success(status === 'queued' ? 'CRM delivery queued' : 'This report is already in CRM');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not queue CRM delivery');
    } finally {
      setPublishing(false);
    }
  }
  return (
    <Section
      title="Hours by client and project"
      description="Completed Solidtime entries from the last 30 complete UTC days."
    >
      {configured ? (
        <Button variant="outline" onClick={load} disabled={loading || publishing}>
          {loading ? 'Loading hours…' : 'Load hours'}
        </Button>
      ) : (
        <p className="text-sm text-muted-foreground">
          Add the Solidtime organization ID and API token in the installer settings to load hours.
        </p>
      )}
      {error && configured ? (
        <p role="alert" className="text-sm">
          {error}
        </p>
      ) : null}
      {report && configured && (
        <div className="ph-no-capture ph-no-record ym-hide-content space-y-3 text-sm">
          <p className="text-muted-foreground">
            From {report.start.slice(0, 10)} to before {report.end.slice(0, 10)} ·{' '}
            {hours(report.hours)}
          </p>
          {report.crmConfigurationInvalid && (
            <p role="alert">CRM company mappings must be a JSON object with UUIDs for both IDs.</p>
          )}
          {report.clients.length ? (
            <ul className="space-y-2">
              {report.clients.map((client) => (
                <li key={client.id ?? 'unassigned'} className="break-words">
                  <span className="font-medium">
                    {client.name ?? (client.id ? `Unlisted client (${client.id})` : 'No client')}
                  </span>{' '}
                  · {hours(client.hours)}
                  {client.crm && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="ms-2"
                      disabled={publishing}
                      onClick={() => setToPublish(client)}
                    >
                      Send to CRM
                    </Button>
                  )}
                  <ul className="list-disc ps-5 text-muted-foreground">
                    {client.projects.map((project) => (
                      <li key={project.id ?? 'unassigned'}>
                        {project.name ??
                          (project.id ? `Unlisted project (${project.id})` : 'No project')}{' '}
                        · {hours(project.hours)}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          ) : (
            <p>No time recorded in this period.</p>
          )}
          <ConfirmDialog
            open={Boolean(toPublish)}
            onOpenChange={(open) => {
              if (!open) setToPublish(undefined);
            }}
            title="Send these hours to CRM?"
            description={
              <span className="ph-no-capture ph-no-record ym-hide-content">
                Send the displayed hours and project names for {toPublish?.name ?? 'this client'} to
                CRM company {toPublish?.crm?.companyId}.
              </span>
            }
            confirmLabel="Queue CRM delivery"
            onConfirm={publish}
            destructive={false}
          />
        </div>
      )}
    </Section>
  );
}

function SetupChecklist({ profile }: { profile: Stack['profile'] }) {
  const remaining = [
    new URL(profile.address).hostname.endsWith('.sslip.io') && {
      title: 'Use your own domain',
      detail:
        'Verify email sign-in before changing domains. Existing passkeys only work on their original domain.',
    },
    !profile.mailFrom && {
      title: 'Connect email',
      detail: 'Run pnpm run infra -- add smtp and set up SPF and DKIM with your mail provider.',
    },
    !profile.paymentsConnected && {
      title: 'Connect payments',
      detail:
        'Add your Stripe keys and webhook signing secret when you are ready to take payments.',
    },
  ].filter((item) => item !== false);
  if (remaining.length === 0) return null;
  const title = 'Finish setup';
  return (
    <section aria-label={title}>
      <Section title={title} description="You can use the workspace while these are deferred.">
        <ul className="divide-y">
          {remaining.map((item) => (
            <li key={item.title} className="flex flex-wrap items-center justify-between gap-2 py-3">
              <div>
                <p className="text-sm font-medium">{item.title}</p>
                <p className="text-sm text-muted-foreground">{item.detail}</p>
              </div>
              <Badge variant="secondary">Do it later</Badge>
            </li>
          ))}
        </ul>
      </Section>
    </section>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 space-y-1">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="truncate font-medium">{value}</dd>
    </div>
  );
}

type RowProps = {
  titleOf: (id: string) => string;
  reported: boolean;
  onPlanCreated: (id: string) => void;
};

function Rows({ rows, ...props }: RowProps & { rows: Component[] }) {
  return (
    <Card className="py-0">
      <CardContent className="divide-y px-0">
        {rows.map((c) => (
          <Row key={c.id} c={c} {...props} />
        ))}
      </CardContent>
    </Card>
  );
}

function Mark({ title }: { title: string }) {
  return (
    <div
      className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-xs font-semibold text-muted-foreground"
      aria-hidden
    >
      {title.slice(0, 2)}
    </div>
  );
}

function Row({ c, ...props }: RowProps & { c: Component }) {
  const used = inUse(c);
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3">
      <Mark title={c.title} />
      <div className="min-w-0 flex-1 basis-56 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{c.title}</span>
          {used && c.mode && <Badge variant="secondary">{MODE[c.mode]}</Badge>}
        </div>
        <p className="text-sm text-muted-foreground">{c.description}</p>
      </div>
      <div className="flex items-center gap-3">
        {used && <StatusDot status={c.status} />}
        {c.url && (
          <Button asChild variant="ghost" size="sm">
            <a href={c.url} target="_blank" rel="noreferrer">
              <ExternalLink /> Open
            </a>
          </Button>
        )}
        {c.id !== 'core' && <ChangeDialog c={c} {...props} />}
      </div>
      {c.id === 'wiki' && c.mode === 'install' && <WikiOwnerSetup />}
    </div>
  );
}

function WikiOwnerSetup() {
  return (
    <details className="min-w-0 basis-full sm:pl-13">
      <summary className="w-fit cursor-pointer rounded-sm py-1 text-sm font-medium underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring">
        Set up wiki owner
      </summary>
      <section className="mt-2 space-y-2" aria-label="Wiki owner setup">
        <p className="text-sm text-muted-foreground">
          Run this on the machine you used to install Orgfold. Pass private JSON with{' '}
          <code>workspaceName</code>, <code>name</code>, <code>email</code>, and{' '}
          <code>password</code>.
        </p>
        <p className="text-sm text-muted-foreground">
          Use your environment name and file path. After the command runs, sign in to the wiki.
        </p>
        <Command
          command="pnpm run infra -- init-wiki production < /path/to/private-wiki-owner.json"
          wrap
        />
      </section>
    </details>
  );
}

function StatusDot({ status }: { status: Status }) {
  const s = STATUS[status];
  return (
    <span className="flex items-center gap-2 text-sm">
      <span className={cn('size-2 rounded-full', s.dot)} aria-hidden />
      {s.label}
    </span>
  );
}

async function rememberPlan(queryClient: QueryClient, plan: Plan) {
  await queryClient.cancelQueries({ queryKey: ['admin', 'stack', 'plans'] });
  queryClient.setQueryData<Plan[]>(['admin', 'stack', 'plans'], (previous = []) =>
    previous.some(({ id }) => id === plan.id) ? previous : [plan, ...previous],
  );
}

function ChangeDialog({ c, titleOf, reported, onPlanCreated }: RowProps & { c: Component }) {
  const used = inUse(c);
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();
  const command = `pnpm run infra -- add ${c.id}`;
  const dialogSession = useRef<symbol>(undefined);
  const createdPlan = useRef<Plan>(undefined);
  const changeOpen = (next: boolean) => {
    dialogSession.current = next ? Symbol() : undefined;
    if (next) createdPlan.current = undefined;
    setOpen(next);
  };
  // One click makes a plan without the agent (like a marketplace's Install); it waits under "Plan
  // a change" for its connect card and approval, as the agent's plans do.
  const add = useMutation({
    mutationFn: ({ mode }: { mode: Mode; session: symbol | undefined }) =>
      api<Plan>('/api/admin/stack/plans', { method: 'POST', json: { component: c.id, mode } }),
    onSuccess: async (plan, { session }) => {
      await rememberPlan(queryClient, plan);
      if (session && session === dialogSession.current) {
        createdPlan.current = plan;
        changeOpen(false);
      } else {
        toast('Plan created');
      }
    },
    onError: (e) => toast.error(e.message),
  });
  // The base (database, S3, mail) changes only through `pnpm run infra` itself.
  const choices =
    c.group === 'base' ? [] : c.modes.filter((m) => m !== c.mode && (m !== 'skip' || used));
  const needs = (c.requires.install ?? []).map((r) => titleOf(r.split(':')[0] ?? r));
  const ways = c.modes.flatMap((m) => {
    if (m === 'install')
      return [
        `Install it on this server${c.ramMiB ? `: reserves ${gib(c.ramMiB)} of memory` : ''}${
          needs.length ? `, needs ${needs.join(' and ')} on this server` : ''
        }.`,
      ];
    if (m === 'connect') return ['Connect the one the company already uses (its address and key).'];
    return used ? ['Remove it from the stack; its data stays where it is.'] : [];
  });

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button variant={used ? 'outline' : 'default'} size="sm">
          {used ? 'Change' : 'Add'}
        </Button>
      </DialogTrigger>
      <DialogContent
        onCloseAutoFocus={(event) => {
          const plan = createdPlan.current;
          if (!plan) return;
          createdPlan.current = undefined;
          event.preventDefault();
          // ORGFOLD-98: give focus to the created plan once the dialog releases it.
          onPlanCreated(plan.id);
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {used ? 'Change' : 'Add'} {c.title}
          </DialogTitle>
          <DialogDescription>
            Changes to the servers run from the machine you set them up from, so no one can change
            them from this page. A plan made here waits for your approval and that run.
          </DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {ways.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
        {c.modes.includes('connect') && <Offers offers={c.offers} />}
        {reported && choices.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {choices.map((m) => (
              <Button
                key={m}
                size="sm"
                variant={m === 'skip' ? 'outline' : 'default'}
                disabled={add.isPending}
                onClick={() => add.mutate({ mode: m, session: dialogSession.current })}
              >
                {VERB[m]}
              </Button>
            ))}
          </div>
        )}
        <div className="space-y-2">
          <p className="text-sm">{reported ? 'Or run on that machine:' : 'Run there:'}</p>
          <Command command={command} />
          <p className="text-sm text-muted-foreground">
            It asks how, shows the plan with the memory it needs, and changes nothing until you
            approve it.
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Command({ command, wrap = false }: { command: string; wrap?: boolean }) {
  return (
    <div className="flex items-center gap-2 rounded-md border bg-muted px-3 py-2">
      <code className={cn('min-w-0 flex-1 text-sm', wrap ? 'wrap-anywhere' : 'truncate')}>
        {command}
      </code>
      <Button
        variant="ghost"
        size="sm"
        onClick={() =>
          navigator.clipboard.writeText(command).then(
            () => toast('Command copied'),
            () => toast.error('Could not copy. Select the command and copy it.'),
          )
        }
      >
        <Copy /> Copy
      </Button>
    </div>
  );
}

const VERB: Record<Mode, string> = {
  install: 'Install on this server',
  connect: 'Connect the existing one',
  skip: 'Remove from the stack',
};
const PLAN_STATUS: Record<Plan['status'], string> = {
  drafting: 'Planning',
  ready: 'Waiting for approval',
  failed: 'No plan',
  off: 'Agent off',
  approved: 'Approved',
  applying: 'Applying',
  applied: 'Applied',
};
const NOT_FRESH = 'approving needs a recent sign-in: sign in again, then approve';

/** "Plan a change": the agent turns a request into catalog actions (docs/admin.md). */
function ModelBlock() {
  const ai = useAi();
  return ai.data ? <ModelSection ai={ai.data} /> : null;
}

function PlanSection({
  components,
  focusedPlan,
  onPlanCreated,
}: {
  components: Component[];
  focusedPlan?: string;
  onPlanCreated: (id: string) => void;
}) {
  const byId = new Map(components.map((c) => [c.id, c]));
  const queryClient = useQueryClient();
  const [request, setRequest] = useState('');
  const plans = useQuery({
    queryKey: ['admin', 'stack', 'plans'],
    queryFn: () => api<Plan[]>('/api/admin/stack/plans'),
    refetchInterval: (q) =>
      q.state.data?.some((p) => ['drafting', 'approved', 'applying'].includes(p.status))
        ? 3000
        : false,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['admin', 'stack', 'plans'] });
  const make = useMutation({
    mutationFn: () => api<Plan>('/api/admin/stack/plans', { method: 'POST', json: { request } }),
    onSuccess: async (plan) => {
      setRequest('');
      await rememberPlan(queryClient, plan);
      onPlanCreated(plan.id);
    },
    onError: (e) => toast.error(e.message),
  });

  return (
    <Section
      title="Plan a change"
      description="Say what the company needs. The agent plans it from the catalog; nothing changes until you approve the plan and run it."
    >
      <div className="space-y-6">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            make.mutate();
          }}
        >
          <label htmlFor="stack-request" className="sr-only">
            What should change
          </label>
          <Textarea
            id="stack-request"
            value={request}
            onChange={(e) => setRequest(e.target.value)}
            placeholder="For example: install a team wiki and connect our existing password vault"
            maxLength={2000}
          />
          <Button type="submit" disabled={request.trim().length < 3 || make.isPending}>
            Make a plan
          </Button>
        </form>
        {plans.data?.length ? (
          <ul className="divide-y" aria-label="Plans">
            {plans.data.map((p) => (
              <PlanItem
                key={p.id}
                plan={p}
                byId={byId}
                shouldFocus={p.id === focusedPlan}
                onDone={refresh}
              />
            ))}
          </ul>
        ) : null}
      </div>
    </Section>
  );
}

type Draft = { revision: string; values: Record<string, string> };
const isDirty = (d: Draft) => Object.values(d.values).some(Boolean);

function PlanItem({
  plan: latest,
  byId,
  shouldFocus,
  onDone,
}: {
  plan: Plan;
  byId: Map<string, Component>;
  shouldFocus: boolean;
  onDone: () => Promise<unknown>;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // Reset the review on a status change without remounting the connection forms.
  const [previous, setPrevious] = useState(latest);
  const [plan, setPlan] = useState(latest);
  // Unsaved connection fields by component, each tied to the revision it was started on.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const unsaved = Object.values(drafts).some(isDirty);
  const [stale, setStale] = useState(false);
  if (latest !== previous) {
    setPrevious(latest);
    // A ready plan stays as reviewed. An approved one shows what the apply command will use.
    if (
      latest.status !== plan.status ||
      latest.current !== plan.current ||
      (latest.status === 'approved' && latest.revision !== plan.revision)
    ) {
      setPlan(latest);
      setStale(false);
    }
  }
  const title = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (shouldFocus) title.current?.focus();
  }, [shouldFocus]);
  const adopt = async (own: Plan) => {
    // Through the list, so a newer state from another session replaces it on the next refresh.
    const queryKey = ['admin', 'stack', 'plans'];
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData<Plan[]>(queryKey, (all) =>
      all?.map((p) => (p.id === own.id ? own : p)),
    );
    // This operator's own change keeps their other drafts current.
    setDrafts((all) =>
      Object.fromEntries(
        Object.entries(all).map(([k, d]) => [
          k,
          d.revision === plan.revision ? { ...d, revision: own.revision } : d,
        ]),
      ),
    );
    setPlan(own);
    return onDone();
  };
  const approve = useMutation({
    mutationFn: (revision: string) =>
      api<Plan>(`/api/admin/stack/plans/${plan.id}/approve`, {
        method: 'POST',
        json: { revision },
      }),
    onSuccess: adopt,
    onError: (e) => (e.message === NOT_FRESH ? setStale(true) : toast.error(e.message)),
  });
  const open = plan.status === 'ready' || plan.status === 'approved';

  return (
    <li className="space-y-3 py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <span
          id={`stack-plan-${plan.id}`}
          ref={title}
          tabIndex={-1}
          className="min-w-0 flex-1 basis-56 scroll-mt-24 rounded-sm font-medium focus-visible:outline-2 focus-visible:outline-ring"
        >
          {plan.request}
        </span>
        <Badge variant={plan.status === 'approved' ? 'default' : 'secondary'}>
          {plan.status === 'ready' && !plan.actions.length ? 'Answered' : PLAN_STATUS[plan.status]}
        </Badge>
      </div>
      {plan.reply && <p className="text-sm text-muted-foreground">{plan.reply}</p>}
      {plan.actions.length > 0 && (
        <ol className="space-y-2" aria-label="Actions">
          {plan.actions.map((a) => (
            <ActionCard
              key={a.component}
              action={a}
              c={byId.get(a.component)}
              plan={plan}
              draft={drafts[a.component]}
              onDraft={(d) => setDrafts((all) => ({ ...all, [a.component]: d }))}
              editable={open && plan.current}
              onDone={adopt}
            />
          ))}
        </ol>
      )}
      {open && !plan.current && (
        <p className="text-sm text-muted-foreground">
          The stack changed since this plan was made. Ask again for a new plan.
        </p>
      )}
      {plan.status === 'ready' && plan.current && plan.actions.length > 0 && (
        <Button
          size="sm"
          onClick={() => approve.mutate(plan.revision)}
          disabled={approve.isPending || unsaved}
        >
          Approve plan
        </Button>
      )}
      {stale && (
        <Alert>
          <AlertTitle>Confirm it is you</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            Approving a plan needs a sign-in in the last 10 minutes. Sign in again, then approve.
            <Button
              size="sm"
              onClick={async () => {
                await authClient.signOut();
                navigate({ to: '/sign-in', search: { redirect: '/admin/stack' } });
              }}
            >
              Sign in again
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {/* Unsaved fields hide the approved values, so the command waits for them too. */}
      {plan.status === 'approved' && plan.current && !unsaved && (
        <div className="space-y-2">
          <p className="text-sm">
            Run the command from the machine where you set up the stack. It uses the approved
            settings and runs once.
          </p>
          <Command command={`pnpm run infra -- apply ${plan.id}`} />
        </div>
      )}
    </li>
  );
}

/**
 * One action of a plan, as a card. A `connect` card takes the address and keys right here (as
 * Lovable's and v0's chats ask for a secret): they go to the API, never to the agent, secrets are
 * encrypted at once and shown again only as their last 4 characters.
 */
function ActionCard({
  action,
  c,
  plan,
  draft,
  onDraft,
  editable,
  onDone,
}: {
  action: Plan['actions'][number];
  c: Component | undefined;
  plan: Plan;
  draft: Draft | undefined;
  onDraft: (draft: Draft) => void;
  editable: boolean;
  onDone: (saved: Plan) => Promise<unknown>;
}) {
  const title = c?.title ?? action.component;
  const missing = action.fields.filter((f) => !f.entered && !f.default).length;
  return (
    <li className="space-y-3 rounded-md border p-3">
      <div className="flex flex-wrap items-center gap-3">
        <Mark title={title} />
        <div className="min-w-0 flex-1 basis-48 space-y-0.5">
          <div className="font-medium">{title}</div>
          <p className="text-sm text-muted-foreground">
            {VERB[action.mode]}
            {action.mode === 'install' && c?.ramMiB ? `, reserves ${gib(c.ramMiB)} of memory` : ''}
          </p>
        </div>
        {action.fields.length > 0 && (
          <Badge variant={missing ? 'outline' : 'secondary'}>
            {missing ? `${missing} to enter` : 'Ready to connect'}
          </Badge>
        )}
      </div>
      {editable && <Offers offers={action.offers} />}
      {action.fields.length > 0 &&
        (editable ? (
          <ConnectForm
            action={action}
            title={title}
            plan={plan}
            draft={draft}
            onDraft={onDraft}
            onDone={onDone}
          />
        ) : (
          <p className="text-sm text-muted-foreground">
            {action.fields.map((f) => f.label).join('; ')}
          </p>
        ))}
    </li>
  );
}

function ConnectForm({
  action,
  title,
  plan: { id: planId, revision },
  draft = { revision, values: {} },
  onDraft,
  onDone,
}: {
  action: Plan['actions'][number];
  title: string;
  plan: Plan;
  draft: Draft | undefined;
  onDraft: (draft: Draft) => void;
  onDone: (saved: Plan) => Promise<unknown>;
}) {
  const { values } = draft;
  const dirty = isDirty(draft);
  const save = useMutation({
    mutationFn: () =>
      api<Plan>(`/api/admin/stack/plans/${planId}/connect/${action.component}`, {
        method: 'PUT',
        json: {
          revision: draft.revision,
          values: Object.fromEntries(Object.entries(values).filter(([, v]) => v.trim())),
        },
      }),
    onSuccess: async (saved) => {
      onDraft({ revision: saved.revision, values: {} });
      await onDone(saved);
      toast('Saved. Keys are encrypted and never shown again.');
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <form
      className="space-y-3"
      aria-label={`Connect ${title}`}
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      {action.fields.map((f) => {
        const id = `connect-${planId}-${f.key}`;
        return (
          <div key={f.key} className="space-y-1">
            <Label htmlFor={id}>{f.label}</Label>
            <Input
              id={id}
              type={f.secret ? 'password' : 'text'}
              autoComplete="off"
              disabled={save.isPending}
              value={values[f.key] ?? ''}
              onChange={(e) =>
                onDraft({
                  revision: dirty ? draft.revision : revision,
                  // A blank value would hide the saved one without counting as an edit.
                  values: { ...values, [f.key]: e.target.value.trim() && e.target.value },
                })
              }
              placeholder={
                f.entered
                  ? f.secret
                    ? `Saved, ends in ${f.entered.slice(1)}`
                    : f.entered
                  : (f.default ?? '')
              }
            />
          </div>
        );
      })}
      <p className="text-sm text-muted-foreground">
        Sent to this server only, not to the agent. Keys are encrypted and used once, when the plan
        runs.
      </p>
      <Button type="submit" size="sm" variant="outline" disabled={save.isPending || !dirty}>
        Save
      </Button>
    </form>
  );
}

/** "No account yet?": services with a free or cheap tier, with the day their terms were checked. */
function Offers({ offers }: { offers: Offer[] }) {
  if (!offers.length) return null;
  return (
    <div className="space-y-1 text-sm">
      <p className="text-muted-foreground">No account yet? These start free or cheap:</p>
      <ul className="space-y-1">
        {offers.map((o) => (
          <li key={o.name}>
            <a href={o.url} target="_blank" rel="noreferrer" className="font-medium underline">
              {o.name}
            </a>
            <span className="text-muted-foreground">
              : {o.free} (checked {o.checked})
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
