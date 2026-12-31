import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { QueryView } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { track } from '@/lib/analytics';
import { api } from '@/lib/api';

const path = '/api/admin/stack/update';
const reasons = {
  absent:
    'The host updater is not installed. Run this once from the management checkout with your environment name.',
  offline: 'The host updater stopped reporting. Check its timer on the server.',
  pending: 'Waiting for the host to verify this release.',
  lookup: 'Could not check the official release. Try again later.',
  unofficial: 'Only official release images can be updated here.',
  busy: 'A deployment or component change is in progress.',
  unverified: 'The running installation does not match a verified release.',
  backups: 'Configure backups and start the backup service before updating here.',
  current: 'No newer release is available.',
  missing: 'Configure these settings before updating.',
  contract: 'This release changes the database in a way that requires a manual update.',
};
const phases = {
  waiting: 'Waiting for the host updater',
  'backing-up': 'Backing up the database',
  updating: 'Updating the installation',
  checking: 'Checking the updated stack',
};
const failures = {
  missing: reasons.missing,
  expired: 'Approval expired after 10 minutes. Review the release again.',
  components: 'The running release is unchanged. Check these components in Stack before retrying.',
  changed: 'The release or installation changed. Review it again.',
  lookup: reasons.lookup,
  backup: 'The backup failed. The running release is unchanged.',
  activation: 'The new release could not start.',
  checks: 'The updated stack failed verification.',
  interrupted: 'The host update was interrupted.',
  rollback: 'Rollback failed. Stop and inspect the server before retrying.',
};
type Offer = {
  id: string;
  from: string;
  version: string;
  stack: string;
  manifest: string;
  commit: string;
  images: Record<string, string>;
};
type Update = {
  latest: { version: string; notes: string } | null;
  offer: Offer | null;
  target: string | null;
  phase: keyof typeof phases | null;
  result: {
    version: string;
    status: 'done' | 'rolled-back' | 'failed';
    missing?: string[];
    components?: string[];
    reason: keyof typeof failures | null;
  } | null;
  reason: keyof typeof reasons | null;
  missing: string[];
};

function resultTitle({ status, reason, version }: NonNullable<Update['result']>) {
  if (status === 'rolled-back') return `Update to ${version} was rolled back`;
  if (status === 'done') return `Update verified · ${version}`;
  if (reason === 'components' || reason === 'expired') return `Update skipped · ${version}`;
  return `Update failed · ${version}`;
}

export function ConsoleUpdate({ address }: { address: string }) {
  const client = useQueryClient();
  const [review, setReview] = useState<Offer | null>(null);
  const query = useQuery({
    queryKey: ['admin', 'release'],
    queryFn: () => api<Update>(path),
    refetchInterval: (q) => (q.state.data?.phase || q.state.error ? 5000 : 30_000),
  });
  const result = query.data?.result;
  useEffect(() => {
    if (result) void client.invalidateQueries({ queryKey: ['admin', 'stack'] });
  }, [client, result]);
  const approve = useMutation({
    mutationFn: (offer: Offer) => api(path, { method: 'POST', json: offer }),
    onSuccess: () => track('console_update_approved'),
    onSettled: () => query.refetch(),
  });
  return (
    <QueryView
      query={query}
      errorTitle="Could not load update status"
      loading={<Skeleton className="h-20 w-full" />}
    >
      {({ latest, offer, reason, missing, phase, target }) => (
        <div className="space-y-3">
          <div role="status" className="space-y-1 wrap-anywhere">
            {phase && (
              <p className="font-medium">
                {phases[phase]} · {target}
              </p>
            )}
            {phase === 'waiting' && reason === 'offline' && <p>{reasons.offline}</p>}
            {result && (
              <>
                <p className={result.status === 'failed' ? 'text-destructive' : 'font-medium'}>
                  {resultTitle(result)}
                </p>
                {result.reason && (
                  <p>
                    {failures[result.reason]}{' '}
                    <code className="block">
                      {(result.components ?? result.missing)?.join(', ')}
                    </code>
                  </p>
                )}
              </>
            )}
          </div>
          {reason && !phase && (latest || reason !== 'lookup') && (
            <div className="space-y-2 text-muted-foreground">
              <p>{reasons[reason]}</p>
              {reason === 'absent' && (
                <code className="block wrap-anywhere">
                  pnpm run infra -- &lt;environment&gt;{' '}
                  <span className="whitespace-nowrap">--install-updater</span>
                </code>
              )}
              {reason === 'missing' && (
                <code className="block wrap-anywhere">{missing.join(', ')}</code>
              )}
            </div>
          )}
          {latest ? (
            <>
              <p>
                Latest release <code className="wrap-anywhere">{latest.version}</code>
              </p>
              <ScrollArea
                type="always"
                role="region"
                aria-label="Release notes"
                className="rounded-md bg-muted **:data-[slot=scroll-area-viewport]:max-h-64 sm:**:data-[slot=scroll-area-viewport]:max-h-72"
              >
                <p className="p-3 whitespace-pre-wrap wrap-anywhere" dir="auto">
                  {latest.notes.trim() || 'No release notes were published.'}
                </p>
              </ScrollArea>
            </>
          ) : (
            <p role="alert">{reasons.lookup}</p>
          )}
          {offer && (
            <>
              <details>
                <summary className="min-h-8 cursor-pointer font-medium max-sm:min-h-11 max-sm:py-3">
                  Image digests and stack revision
                </summary>
                <dl className="mt-2 space-y-2">
                  {Object.entries({ ...offer.images, Stack: offer.stack }).map(([name, value]) => (
                    <div key={name}>
                      <dt>{name}</dt>
                      <dd className="break-all font-mono text-xs text-muted-foreground">{value}</dd>
                    </div>
                  ))}
                </dl>
              </details>
              <Button
                className="max-sm:min-h-11"
                size="sm"
                disabled={approve.isPending}
                onClick={() => setReview(offer)}
              >
                {approve.isPending ? 'Requesting update…' : `Update to ${offer.version}`}
              </Button>
            </>
          )}
          {phase && (
            <p className="text-muted-foreground">
              Wait for the result before running update commands.
            </p>
          )}
          {approve.error && (
            <p role="alert" className="text-destructive">
              {approve.error.message}
            </p>
          )}
          <ConfirmDialog
            open={Boolean(review)}
            onOpenChange={(open) => {
              if (!open) setReview(null);
            }}
            title={`Update Orgfold from ${review?.from} to ${review?.version}?`}
            description={
              <span className="wrap-anywhere">
                {address} will check the running stack before backing up the database and restarting
                the app. If the new release fails its checks, the server will try to restore the
                previous release. The app may be briefly unavailable.
              </span>
            }
            confirmLabel="Approve update"
            destructive={false}
            onConfirm={() => {
              if (review) approve.mutate(review);
            }}
          />
        </div>
      )}
    </QueryView>
  );
}
