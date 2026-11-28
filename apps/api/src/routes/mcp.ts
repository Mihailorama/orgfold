import { createHash } from 'node:crypto';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { env } from '../env.ts';
import { isEnabled } from '../flags.ts';
import {
  StaffDraftInput,
  StaffDraftReceipt,
  StaffProject,
  StaffSourceQuery,
  StaffSourceSearch,
  StaffTable,
  StaffTableFilename,
  verifyStaffProjectKey,
} from '../staff-sso.ts';
import { bearerToken, type Scope, verifiedKey } from '../tenant.ts';
import { Id, Project, ProjectInput } from './projects.ts';

type ToolScope = Scope | 'staff-project:read' | 'staff-project:propose' | 'staff-table:read';

/**
 * MCP server for organization API keys and scoped staff tools (docs/mcp.md): Streamable HTTP at /mcp,
 * stateless (spec 2026-07-28, plus the SDK's stateless fallback for 2025-era clients), so any
 * replica serves any request. Each tool calls the REST route it mirrors in-process with the
 * caller's key: the same scope check, entitlements, withTenant (RLS), audit row and webhook event.
 */
export const mcpRoutes: FastifyPluginAsync = async (app) => {
  const rest = async (
    req: FastifyRequest,
    tool: string,
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
  ) => {
    req.log.info({ mcpTool: tool }, 'mcp tool call');
    const res = await app.inject({
      method,
      url,
      remoteAddress: req.ip,
      headers: { authorization: req.headers.authorization ?? '' },
      ...(payload && { payload }),
    });
    const body = res.body ? res.json() : undefined;
    if (res.statusCode >= 400) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: body?.message ?? body?.error ?? `HTTP ${res.statusCode}` },
        ],
      };
    }
    const data = Array.isArray(body) ? { projects: body } : body;
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(data) }],
      structuredContent: data,
    };
  };

  // Tools a key's scopes do not cover are not listed; the REST route enforces the scope anyway.
  const server = (req: FastifyRequest, scopes: Set<ToolScope>) => {
    const mcp = new McpServer({ name: env.APP_NAME, version: '1.0.0' });
    const read = { readOnlyHint: true, openWorldHint: false };
    if (scopes.has('staff-project:read')) {
      mcp.registerTool(
        'find_company_sources',
        {
          description:
            'Find shared company projects by all or part of their name and list the shared tables in them. Use the returned IDs to read a brief or table.',
          inputSchema: StaffSourceQuery,
          outputSchema: StaffSourceSearch,
          annotations: read,
        },
        (input) =>
          rest(req, 'find_company_sources', 'POST', '/api/staff-agents/sources/search', input),
      );
      mcp.registerTool(
        'get_company_project',
        {
          description: 'Read the brief of a company project shared with this workspace by ID.',
          inputSchema: Id,
          outputSchema: StaffProject,
          annotations: read,
        },
        ({ id }) => rest(req, 'get_company_project', 'GET', `/api/staff-agents/projects/${id}`),
      );
    }
    if (scopes.has('staff-table:read')) {
      mcp.registerTool(
        'read_company_table',
        {
          description:
            'Read one shared company CSV or TSV table as UTF-8 text. Pass the project ID and either the exact filename, such as "metrics.csv", or the table ID.',
          inputSchema: Id.extend({
            tableId: z.uuid().optional(),
            filename: StaffTableFilename.optional(),
          }).refine(({ tableId, filename }) => Boolean(tableId) !== Boolean(filename), {
            message: 'Provide exactly one of tableId or filename',
          }),
          outputSchema: StaffTable,
          annotations: read,
        },
        ({ id, tableId, filename }) => {
          const selector = tableId
            ? `/${tableId}`
            : `?${new URLSearchParams({ filename: filename! })}`;
          return rest(
            req,
            'read_company_table',
            'GET',
            `/api/staff-agents/projects/${id}/tables${selector}`,
          );
        },
      );
    }
    if (scopes.has('staff-project:propose')) {
      mcp.registerTool(
        'propose_company_project_update',
        {
          description:
            'Draft a project-description update for the owner. Pass the revision from get_company_project.',
          inputSchema: Id.extend(StaffDraftInput.shape),
          outputSchema: StaffDraftReceipt,
          annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
          },
        },
        ({ id, description, revision }) =>
          rest(
            req,
            'propose_company_project_update',
            'POST',
            `/api/staff-agents/projects/${id}/drafts`,
            { description, revision },
          ),
      );
    }
    if (scopes.has('projects:read')) {
      mcp.registerTool(
        'list_projects',
        {
          description: "List the organization's projects, newest first.",
          outputSchema: z.object({ projects: z.array(Project) }),
          annotations: read,
        },
        () => rest(req, 'list_projects', 'GET', '/api/projects'),
      );
      mcp.registerTool(
        'get_project',
        {
          description: 'Get one project by id.',
          inputSchema: Id,
          outputSchema: Project,
          annotations: read,
        },
        ({ id }) => rest(req, 'get_project', 'GET', `/api/projects/${id}`),
      );
    }
    if (scopes.has('projects:write')) {
      mcp.registerTool(
        'create_project',
        {
          description: 'Create a project. Counts against the plan limit.',
          inputSchema: ProjectInput,
          outputSchema: Project,
          annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
          },
        },
        (input) => rest(req, 'create_project', 'POST', '/api/projects', input),
      );
    }
    return mcp;
  };

  const handler = createMcpHandler(({ authInfo }) => {
    const { req, scopes } = authInfo!.extra as { req: FastifyRequest; scopes: Set<ToolScope> };
    return server(req, scopes);
  });
  app.addHook('onClose', () => handler.close());

  app.route({
    method: ['GET', 'POST', 'DELETE', 'HEAD'],
    url: '/mcp',
    exposeHeadRoute: false,
    schema: { hide: true },
    // Own counter per key: a tool call also counts once against the REST route's per-key limit.
    config: {
      rateLimit: {
        max: env.API_KEY_RATE_LIMIT_PER_MINUTE,
        timeWindow: '1 minute',
        keyGenerator: (req) =>
          `mcp:${createHash('sha256')
            .update(bearerToken(req) ?? '')
            .digest('base64url')}`,
      },
    },
    handler: async (req, reply) => {
      const staff = await verifyStaffProjectKey(bearerToken(req) ?? '');
      const key = staff ? null : await verifiedKey(req, reply);
      if (!staff && !key) return reply;
      const identity = staff ?? { userId: `apikey:${key!.id}`, orgId: key!.referenceId };
      if (!(await isEnabled('mcp-server', identity))) {
        return reply.code(404).send({ error: 'not found' });
      }
      // ORGFOLD-142: Hermes probes with HEAD, which the MCP transport does not implement.
      if (req.method === 'HEAD') {
        return reply.header('allow', 'GET, POST, DELETE').code(405).send();
      }
      const scopes = new Set<ToolScope>(
        staff
          ? [
              'staff-project:read',
              ...(staff.mayDraft ? ['staff-project:propose' as const] : []),
              ...(staff.mayReadTables ? ['staff-table:read' as const] : []),
            ]
          : Object.entries(key?.permissions ?? {}).flatMap(([r, actions]) =>
              actions.map((a) => `${r}:${a}` as Scope),
            ),
      );
      const headers = fromNodeHeaders(req.headers);
      headers.delete('content-length');
      const res = await handler.fetch(
        new Request(new URL(req.url, env.BETTER_AUTH_URL), { method: req.method, headers }),
        {
          parsedBody: req.body,
          authInfo: {
            token: '',
            clientId: key?.id ?? identity.userId,
            scopes: [...scopes],
            extra: { req, scopes },
          },
        },
      );
      // SSE responses must not be buffered by nginx (apps/web/nginx.conf.template).
      reply.header('x-accel-buffering', 'no');
      return reply.send(res);
    },
  });
};
