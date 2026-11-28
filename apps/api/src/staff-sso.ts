import { createHash } from 'node:crypto';
import { auditLog, member, organization, projects, type Tx, user, withOrg } from '@app/db';
import { APIError } from 'better-auth/api';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from './db.ts';

export const STAFF_AGENT_CLIENT = 'staff-agent-gate';
export const STAFF_SEAT = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const staffWorkspaceGroup = (seat: string) => `agent-workspace:${seat}`;
export const StaffProject = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
});

const config = z.object({
  orgId: z.string().min(1),
  seats: z.record(
    z.string().min(1),
    z.union([
      z.object({ name: z.string().regex(STAFF_SEAT), membershipId: z.string().min(1) }),
      z.string().regex(STAFF_SEAT),
    ]),
  ),
  projectReads: z
    .record(
      z.string().regex(/^[a-f0-9]{64}$/),
      z.object({
        userId: z.string().min(1),
        membershipId: z.string().min(1).optional(),
        projectIds: z.array(z.uuid()).min(1),
      }),
    )
    .default({}),
});

function readConfig() {
  const value = process.env.STAFF_AGENT_SEATS;
  if (!value) return;
  try {
    const staff = config.parse(JSON.parse(value));
    const names = Object.values(staff.seats).map((seat) =>
      typeof seat === 'string' ? seat : seat.name,
    );
    if (
      new Set(names).size === names.length &&
      Object.values(staff.projectReads).every(({ userId }) => Object.hasOwn(staff.seats, userId))
    ) {
      // A legacy name-only seat cannot be safely assigned without its current membership ID.
      const seats = Object.fromEntries(
        Object.entries(staff.seats).flatMap(([id, seat]) =>
          typeof seat === 'string' ? [] : [[id, seat] as const],
        ),
      );
      const projectReads = Object.fromEntries(
        Object.entries(staff.projectReads).flatMap(([key, grant]) =>
          grant.membershipId
            ? [[key, { ...grant, membershipId: grant.membershipId }] as const]
            : [],
        ),
      );
      return { orgId: staff.orgId, seats, projectReads };
    }
  } catch {}
  throw new Error('STAFF_AGENT_SEATS must specify an organization, unique seats and valid grants');
}

const staff = readConfig();

export function staffWorkspaceAssignments() {
  if (!staff) return [];
  const reads = Object.values(staff.projectReads);
  return Object.entries(staff.seats).map(([userId, seat]) => ({
    name: seat.name,
    userId,
    readableProjects: [
      ...new Set(
        reads
          .filter((grant) => grant.userId === userId && grant.membershipId === seat.membershipId)
          .flatMap((grant) => grant.projectIds),
      ),
    ],
  }));
}

async function activeStaffMembership(tx: typeof db | Tx, orgId: string, userId: string) {
  const [access] = await tx
    .select({
      id: member.id,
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
  if (
    access?.emailVerified &&
    !access.suspendedAt &&
    (!access.requireTwoFactor || access.twoFactorEnabled)
  )
    return access.id;
}

function staffProjectGrant(token: string) {
  if (!staff || !/^[a-f0-9]{64}$/.test(token)) return null;
  const digest = createHash('sha256').update(token).digest('hex');
  const grant = staff.projectReads[digest];
  if (!grant || staff.seats[grant.userId]?.membershipId !== grant.membershipId) return null;
  return { ...grant, orgId: staff.orgId };
}

export async function verifyStaffProjectKey(token: string) {
  const grant = staffProjectGrant(token);
  if (!grant || (await activeStaffMembership(db, grant.orgId, grant.userId)) !== grant.membershipId)
    return null;
  return { orgId: grant.orgId, userId: grant.userId };
}

export async function readStaffProject(token: string, projectId: string) {
  const grant = staffProjectGrant(token);
  if (!grant?.projectIds.includes(projectId)) return null;

  return withOrg(db, grant.orgId, async (tx) => {
    if ((await activeStaffMembership(tx, grant.orgId, grant.userId)) !== grant.membershipId) {
      return null;
    }
    const [project] = await tx
      .select({ id: projects.id, name: projects.name, description: projects.description })
      .from(projects)
      .where(eq(projects.id, projectId));
    if (!project) return null;
    await tx.insert(auditLog).values({
      orgId: grant.orgId,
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
  if (
    !staff ||
    !seat ||
    !user ||
    (await activeStaffMembership(db, staff.orgId, user.id)) !== seat.membershipId
  ) {
    throw denied();
  }
  return { groups: [staffWorkspaceGroup(seat.name)] };
}
