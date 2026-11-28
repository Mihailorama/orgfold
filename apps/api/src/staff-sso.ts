import { member, organization } from '@app/db';
import { APIError } from 'better-auth/api';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from './db.ts';

export const STAFF_AGENT_CLIENT = 'staff-agent-gate';
export const STAFF_SEAT = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const staffWorkspaceGroup = (seat: string) => `agent-workspace:${seat}`;

const config = z.object({
  orgId: z.string().min(1),
  seats: z.record(z.string().min(1), z.string().regex(STAFF_SEAT)),
});

function readConfig() {
  const value = process.env.STAFF_AGENT_SEATS;
  if (!value) return;
  try {
    const staff = config.parse(JSON.parse(value));
    const names = Object.values(staff.seats);
    if (new Set(names).size === names.length) return staff;
  } catch {}
  throw new Error('STAFF_AGENT_SEATS must specify an organization and unique workspace names');
}

const staff = readConfig();

export async function staffAgentClaims(
  user:
    | {
        id: string;
        emailVerified: boolean;
        twoFactorEnabled?: boolean | null;
      }
    | null
    | undefined,
) {
  const seat =
    user && staff && Object.hasOwn(staff.seats, user.id) ? staff.seats[user.id] : undefined;
  const denied = () => new APIError('FORBIDDEN', { message: 'workspace access is unavailable' });
  if (!staff || !seat || !user?.emailVerified) throw denied();
  const [access] = await db
    .select({
      suspendedAt: organization.suspendedAt,
      requireTwoFactor: organization.requireTwoFactor,
    })
    .from(member)
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .where(and(eq(member.organizationId, staff.orgId), eq(member.userId, user.id)))
    .limit(1);
  if (!access || access.suspendedAt || (access.requireTwoFactor && !user.twoFactorEnabled)) {
    throw denied();
  }
  return { groups: [staffWorkspaceGroup(seat)] };
}
