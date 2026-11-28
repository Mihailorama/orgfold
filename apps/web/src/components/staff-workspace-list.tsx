import { Badge } from '@/components/ui/badge';
import type { Ok } from '@/lib/api';

type OwnerWorkspace = Ok<'/api/staff-agents/access', 'get'>[number];
export type StaffWorkspace = Omit<OwnerWorkspace, 'active'> & { active?: boolean };

export function StaffWorkspaceList({ workspaces }: { workspaces: StaffWorkspace[] }) {
  return (
    <ul className="space-y-3 text-sm">
      {workspaces.map((seat) => (
        <li key={seat.name} className="grid gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{seat.name}</span>
            <Badge variant="secondary">
              {seat.active === undefined ? 'Configured' : seat.active ? 'Active' : 'Blocked'}
            </Badge>
          </div>
          <span className="break-all text-muted-foreground">User {seat.userId}</span>
          {seat.readableProjects.length ? (
            <ul className="list-disc space-y-1 ps-5" aria-label="Configured project IDs">
              {seat.readableProjects.map((id) => (
                <li key={id} className="break-all">
                  {id}
                  {seat.draftableProjects?.includes(id) && ' · Can propose updates'}
                </li>
              ))}
            </ul>
          ) : (
            <span className="text-muted-foreground">No project grants</span>
          )}
          {seat.readableTables?.length ? (
            <ul className="list-disc space-y-1 ps-5" aria-label="Configured table IDs">
              {seat.readableTables.map((id) => (
                <li key={id} className="break-all">
                  Read table {id}
                </li>
              ))}
            </ul>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
