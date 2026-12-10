import { createHash } from 'node:crypto';
import {
  attachments,
  auditLog,
  member,
  organization,
  projects,
  staffProjectDrafts,
  type Tx,
  user,
  withOrg,
} from '@app/db';
import { APIError } from 'better-auth/api';
import { and, between, eq, getTableColumns, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  isStaffTable,
  MAX_STAFF_TABLE_BYTES,
  STAFF_TABLE_EXTENSION,
  STAFF_TABLE_GENERIC_MIME_TYPES,
  STAFF_TABLE_MIME_TYPES,
} from '../../../config/staff-table.ts';
import { db } from './db.ts';
import { attachmentKey, readAttachmentText } from './s3.ts';

export const STAFF_AGENT_CLIENT = 'staff-agent-gate';
export const STAFF_ACCESS_CONTRACT = 'membership-v1';
export const STAFF_SEAT = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const staffWorkspaceGroup = (seat: string) => `agent-workspace:${seat}`;
export const StaffProject = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
});
export const StaffDraftInput = z.object({
  description: z.string().trim().min(1).max(2000),
  revision: StaffProject.shape.revision,
});
export const StaffDraftReceipt = z.object({ id: z.uuid() });
export const StaffTable = z.object({ id: z.uuid(), filename: z.string(), content: z.string() });
export const StaffTableFilename = z
  .string()
  .min(1)
  .max(255)
  .refine((filename) => !filename.includes('\0'));
export const StaffSourceQuery = z.object({
  query: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((query) => !query.includes('\0')),
});
export const StaffSourceSearch = z.object({
  projects: z.array(
    StaffProject.pick({ id: true, name: true }).extend({
      tables: z.array(StaffTable.pick({ id: true, filename: true })),
      moreTables: z.boolean(),
    }),
  ),
  moreProjects: z.boolean(),
});
export const StaffWorkspace = z.object({
  name: z.string(),
  userId: z.string(),
  userName: z.string().optional(),
  active: z.boolean(),
  readableProjects: z.array(z.uuid()),
  draftableProjects: z.array(z.uuid()).optional(),
  readableTables: z.array(z.uuid()).optional(),
  projectNames: z.record(z.uuid(), z.string()).optional(),
  tableNames: z.record(z.uuid(), z.string()).optional(),
});
const projectRevision = (id: string, description: string | null) =>
  createHash('sha256')
    .update(JSON.stringify([id, description]))
    .digest('hex');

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
      z
        .object({
          userId: z.string().min(1),
          membershipId: z.string().min(1).optional(),
          projectIds: z.array(z.uuid()).min(1),
          draftProjectIds: z.array(z.uuid()).default([]),
          tableIds: z.array(z.uuid()).default([]),
        })
        .refine((grant) => grant.draftProjectIds.every((id) => grant.projectIds.includes(id))),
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

export async function staffWorkspaceAssignments(orgId?: string) {
  if (!staff || (orgId !== undefined && orgId !== staff.orgId)) return [];
  const seats = Object.entries(staff.seats);
  if (!seats.length) return [];
  const memberships = await activeStaffMemberships(
    db,
    staff.orgId,
    seats.map(([, seat]) => seat.membershipId),
  );
  const reads = Object.values(staff.projectReads);
  const assignments = seats.map(([userId, seat]) => {
    const grants = reads.filter(
      (grant) => grant.userId === userId && grant.membershipId === seat.membershipId,
    );
    const membership = memberships.get(seat.membershipId);
    const active = membership?.userId === userId;
    const draftableProjects = [...new Set(grants.flatMap((grant) => grant.draftProjectIds))];
    const readableTables = [...new Set(grants.flatMap((grant) => grant.tableIds))];
    return {
      grants,
      name: seat.name,
      userId,
      active,
      ...(active && { userName: membership.userName }),
      readableProjects: [...new Set(grants.flatMap((grant) => grant.projectIds))],
      ...(draftableProjects.length ? { draftableProjects } : {}),
      ...(readableTables.length ? { readableTables } : {}),
    };
  });
  // ORGFOLD-142: resolve labels in the staff tenant, using only IDs from active grants.
  const visibleGrants = assignments.flatMap(({ active, grants }) => (active ? grants : []));
  if (!visibleGrants.length) return assignments.map(({ grants: _grants, ...seat }) => seat);
  const projectIds = [...new Set(visibleGrants.flatMap((grant) => grant.projectIds))];
  const tableIds = [...new Set(visibleGrants.flatMap((grant) => grant.tableIds))];
  const [projectRows, tableRows] = await withOrg(db, staff.orgId, (tx) =>
    Promise.all([
      tx
        .select({ id: projects.id, name: projects.name })
        .from(projects)
        .where(inArray(projects.id, projectIds)),
      tx
        .select({
          id: attachments.id,
          projectId: attachments.projectId,
          filename: attachments.filename,
        })
        .from(attachments)
        .innerJoin(projects, eq(attachments.projectId, projects.id))
        .where(and(inArray(attachments.id, tableIds), eligibleStaffTable())),
    ]),
  );
  const projectsById = new Map(projectRows.map(({ id, name }) => [id, name]));
  const tablesById = new Map(tableRows.map((table) => [table.id, table]));
  return assignments.map(({ grants, ...seat }) => {
    if (!seat.active) return seat;
    const projectNames = Object.fromEntries(
      seat.readableProjects.flatMap((id) => {
        const name = projectsById.get(id);
        return name === undefined ? [] : [[id, name] as const];
      }),
    );
    const tableNames = Object.fromEntries(
      (seat.readableTables ?? []).flatMap((id) => {
        const table = tablesById.get(id);
        return table &&
          grants.some(
            (grant) => grant.projectIds.includes(table.projectId) && grant.tableIds.includes(id),
          )
          ? [[id, table.filename] as const]
          : [];
      }),
    );
    return { ...seat, projectNames, tableNames };
  });
}

async function activeStaffMemberships(
  tx: typeof db | Tx,
  orgId: string,
  membershipIds: string[],
  lock = false,
) {
  if (!membershipIds.length) return new Map<string, { userId: string; userName: string }>();
  const query = tx
    .select({ id: member.id, userId: member.userId, userName: user.name })
    .from(member)
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .innerJoin(user, eq(member.userId, user.id))
    .where(
      and(
        eq(member.organizationId, orgId),
        inArray(member.id, membershipIds),
        isNull(organization.suspendedAt),
        eq(user.emailVerified, true),
        or(eq(organization.requireTwoFactor, false), eq(user.twoFactorEnabled, true)),
      ),
    );
  const memberships = await (lock
    ? query.for('share', { of: [member, organization, user] })
    : query);
  return new Map(memberships.map(({ id, ...membership }) => [id, membership]));
}

async function hasStaffMembership(
  tx: typeof db | Tx,
  orgId: string,
  membershipId: string,
  userId: string,
  lock = false,
) {
  return (
    (await activeStaffMemberships(tx, orgId, [membershipId], lock)).get(membershipId)?.userId ===
    userId
  );
}

function staffProjectGrant(token: string) {
  if (!staff || !/^[a-f0-9]{64}$/.test(token)) return null;
  return staffGrantByDigest(createHash('sha256').update(token).digest('hex'));
}

function staffGrantByDigest(digest: string) {
  if (!staff) return null;
  const grant = staff.projectReads[digest];
  if (!grant || staff.seats[grant.userId]?.membershipId !== grant.membershipId) return null;
  return { ...grant, orgId: staff.orgId, digest };
}

export async function verifyStaffProjectKey(token: string) {
  const grant = staffProjectGrant(token);
  if (!grant || !(await hasStaffMembership(db, grant.orgId, grant.membershipId, grant.userId)))
    return null;
  return {
    orgId: grant.orgId,
    userId: grant.userId,
    mayDraft: grant.draftProjectIds.length > 0,
    mayReadTables: grant.tableIds.length > 0,
  };
}

const eligibleStaffTable = () =>
  and(
    between(attachments.size, 1, MAX_STAFF_TABLE_BYTES),
    or(
      inArray(attachments.contentType, STAFF_TABLE_MIME_TYPES),
      and(
        inArray(attachments.contentType, STAFF_TABLE_GENERIC_MIME_TYPES),
        sql`${attachments.filename} ~* ${STAFF_TABLE_EXTENSION}`,
      ),
    ),
  );

// ORGFOLD-142: project and attachment names are visible only within the same grant as their reads.
export async function findStaffSources(token: string, query: string) {
  const grant = staffProjectGrant(token);
  if (!grant) return null;
  const limit = 10;
  return withOrg(db, grant.orgId, async (tx) => {
    if (!(await hasStaffMembership(tx, grant.orgId, grant.membershipId, grant.userId, true)))
      return null;

    const matched = await tx
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(
        and(
          inArray(projects.id, grant.projectIds),
          sql`strpos(lower(${projects.name}), lower(${query})) > 0`,
        ),
      )
      .orderBy(projects.name, projects.id)
      .limit(limit + 1);
    const selected = matched.slice(0, limit);
    const eligible = tx
      .select({
        id: attachments.id,
        projectId: attachments.projectId,
        filename: attachments.filename,
        position: sql<number>`row_number() over (
          partition by ${attachments.projectId} order by ${attachments.filename}, ${attachments.id}
        )`.as('position'),
      })
      .from(attachments)
      .where(
        and(
          inArray(
            attachments.projectId,
            selected.map(({ id }) => id),
          ),
          inArray(attachments.id, grant.tableIds),
          eligibleStaffTable(),
        ),
      )
      .as('eligible_staff_tables');
    const files = await tx
      .select({ id: eligible.id, projectId: eligible.projectId, filename: eligible.filename })
      .from(eligible)
      .where(lte(eligible.position, limit + 1))
      .orderBy(eligible.projectId, eligible.position);
    await tx.insert(auditLog).values({
      orgId: grant.orgId,
      actorId: grant.userId,
      action: 'staff_agent.sources.search',
      target: grant.orgId,
    });
    return {
      moreProjects: matched.length > limit,
      projects: selected.map((project) => {
        const tables = files.filter((file) => file.projectId === project.id);
        return {
          ...project,
          tables: tables.slice(0, limit).map(({ id, filename }) => ({ id, filename })),
          moreTables: tables.length > limit,
        };
      }),
    };
  });
}

export async function readStaffProject(token: string, projectId: string) {
  const grant = staffProjectGrant(token);
  if (!grant?.projectIds.includes(projectId)) return null;

  return withOrg(db, grant.orgId, async (tx) => {
    if (!(await hasStaffMembership(tx, grant.orgId, grant.membershipId, grant.userId))) {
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
    return { ...project, revision: projectRevision(project.id, project.description) };
  });
}

// ORGFOLD-142: share a specific table, without handing the agent a reusable S3 URL.
export async function readStaffTable(
  token: string,
  projectId: string,
  selector: { tableId: string } | { filename: string },
) {
  const grant = staffProjectGrant(token);
  if (!grant?.projectIds.includes(projectId) || !grant.tableIds.length) return null;
  if ('tableId' in selector && !grant.tableIds.includes(selector.tableId)) return null;
  return withOrg(db, grant.orgId, async (tx) => {
    if (!(await hasStaffMembership(tx, grant.orgId, grant.membershipId, grant.userId, true)))
      return null;
    const tables = await tx
      .select(getTableColumns(attachments))
      .from(attachments)
      .innerJoin(projects, eq(attachments.projectId, projects.id))
      .where(
        and(
          eq(attachments.projectId, projectId),
          eligibleStaffTable(),
          'tableId' in selector
            ? eq(attachments.id, selector.tableId)
            : and(
                inArray(attachments.id, grant.tableIds),
                eq(attachments.filename, selector.filename),
              ),
        ),
      )
      .limit(2);
    const [table] = tables;
    if (
      tables.length !== 1 ||
      !table ||
      !isStaffTable(table.filename, table.contentType) ||
      table.size < 1 ||
      table.size > MAX_STAFF_TABLE_BYTES
    )
      return null;
    const content = await readAttachmentText(attachmentKey(table), table.size);
    if (content === null) return null;
    await tx.insert(auditLog).values({
      orgId: grant.orgId,
      actorId: grant.userId,
      action: 'staff_agent.table.read',
      target: table.id,
    });
    return { id: table.id, filename: table.filename, content };
  });
}

export async function proposeStaffProjectDraft(
  token: string,
  projectId: string,
  { description, revision }: z.infer<typeof StaffDraftInput>,
) {
  const grant = staffProjectGrant(token);
  if (!grant?.draftProjectIds.includes(projectId)) return null;

  return withOrg(db, grant.orgId, async (tx) => {
    if (!(await hasStaffMembership(tx, grant.orgId, grant.membershipId, grant.userId, true)))
      return null;
    const [project] = await tx
      .select({ description: projects.description })
      .from(projects)
      .where(eq(projects.id, projectId));
    if (!project) return null;
    if (
      projectRevision(projectId, project.description) !== revision ||
      project.description === description
    ) {
      return { conflict: true } as const;
    }
    const [draft] = await tx
      .insert(staffProjectDrafts)
      .values({
        orgId: grant.orgId,
        projectId,
        authorId: grant.userId,
        grantDigest: grant.digest,
        previousDescription: project.description,
        description,
      })
      .returning({ id: staffProjectDrafts.id });
    await tx.insert(auditLog).values({
      orgId: grant.orgId,
      actorId: grant.userId,
      action: 'staff_agent.project.propose',
      target: draft!.id,
    });
    return draft!;
  });
}

export async function staffDraftAuthorized(tx: Tx, draft: typeof staffProjectDrafts.$inferSelect) {
  const grant = staffGrantByDigest(draft.grantDigest);
  return (
    grant?.orgId === draft.orgId &&
    grant.userId === draft.authorId &&
    grant.draftProjectIds.includes(draft.projectId) &&
    (await hasStaffMembership(tx, grant.orgId, grant.membershipId, grant.userId, true))
  );
}

export async function activeStaffDraftGrants(tx: Tx, orgId: string, projectId: string) {
  if (staff?.orgId !== orgId) return [];
  const grants = Object.entries(staff.projectReads).filter(
    ([, grant]) =>
      staff.seats[grant.userId]?.membershipId === grant.membershipId &&
      grant.draftProjectIds.includes(projectId),
  );
  const active = await activeStaffMemberships(
    tx,
    orgId,
    grants.map(([, grant]) => grant.membershipId),
  );
  return grants
    .filter(([, grant]) => active.get(grant.membershipId)?.userId === grant.userId)
    .map(([digest, grant]) => ({ digest, userId: grant.userId }));
}
export async function staffAgentClaims(user: { id: string } | null | undefined) {
  const seat =
    user && staff && Object.hasOwn(staff.seats, user.id) ? staff.seats[user.id] : undefined;
  const denied = () => new APIError('FORBIDDEN', { message: 'workspace access is unavailable' });
  if (
    !staff ||
    !seat ||
    !user ||
    !(await hasStaffMembership(db, staff.orgId, seat.membershipId, user.id))
  ) {
    throw denied();
  }
  return { groups: [staffWorkspaceGroup(seat.name)] };
}
