import { createHash } from 'node:crypto';
import { auditLog, member, organization, projects, type Tx, user, withOrg } from '@app/db';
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
  projectReads: z
    .record(
      z.string().regex(/^[a-f0-9]{64}$/),
      z.object({ userId: z.string().min(1), projectIds: z.array(z.uuid()).min(1) }),
    )
    .default({}),
});

function readConfig() {
  const value = process.env.STAFF_AGENT_SEATS;
  if (!value) return;
  try {
    const staff = config.parse(JSON.parse(value));
    const names = Object.values(staff.seats);
    if (
      new Set(names).size === names.length &&
      Object.values(staff.projectReads).every(({ userId }) => Object.hasOwn(staff.seats, userId))
    )
      return staff;
  } catch {}
  throw new Error('STAFF_AGENT_SEATS must specify an organization, unique seats and valid grants');
}

const staff = readConfig();

async function hasStaffAccess(tx: typeof db | Tx, orgId: string, userId: string) {
  const [access] = await tx
    .select({
      suspendedAt: organization.suspendedAt,
      requireTwoFactor: organization.requireTwoFactor,
      twoFactorEnabled: user.twoFactorEnabled,
      emailVerified: user.emailVerified,
    })
    .from(member)
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .innerJoin(user, eq(member.userId, user.id))
    .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
    .limit(1);
  return (
    access?.emailVerified &&
    !access.suspendedAt &&
    (!access.requireTwoFactor || access.twoFactorEnabled)
  );
}

export async function readStaffProject(token: string, projectId: string) {
  if (!staff || !/^[a-f0-9]{64}$/.test(token)) return null;
  const digest = createHash('sha256').update(token).digest('hex');
  const grant = staff.projectReads[digest];
  if (!grant?.projectIds.includes(projectId)) return null;

  return withOrg(db, staff.orgId, async (tx) => {
    if (!(await hasStaffAccess(tx, staff.orgId, grant.userId))) return null;
    const [project] = await tx
      .select({ id: projects.id, name: projects.name, description: projects.description })
      .from(projects)
      .where(eq(projects.id, projectId));
    if (!project) return null;
    await tx.insert(auditLog).values({
      orgId: staff.orgId,
      actorId: grant.userId,
      action: 'staff_agent.project.read',
      target: project.id,
    });
    return project;
  });
}

export async function staffAgentClaims(user: { id: string } | null | undefined) {
  const seat =
    user && staff && Object.hasOwn(staff.seats, user.id) ? staff.seats[user.id] : undefined;
  const denied = () => new APIError('FORBIDDEN', { message: 'workspace access is unavailable' });
  if (!staff || !seat || !user || !(await hasStaffAccess(db, staff.orgId, user.id))) {
    throw denied();
  }
  return { groups: [staffWorkspaceGroup(seat)] };
}
