import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import { assertRole, assertScope, livePrincipal } from './identity.js';
import { recordMcpAudit } from './audit.js';
import type { McpDeps, McpPrincipal, McpScopeName } from './types.js';

/**
 * The helpers the tools share.
 *
 * Every tool works on the live state of the account: the role, the workspace
 * and the link are read again from the database before the tool does its work,
 * so a change that happened while the request was on its way is honoured.
 */

/** The answer of a tool. */
export type McpToolResult = CallToolResult;

/**
 * Registers one tool.
 *
 * The schema is a strict object, so an argument that the tool does not know
 * is refused instead of being ignored.
 */
export function defineTool<S extends z.ZodTypeAny>(
  server: McpServer,
  name: string,
  description: string,
  schema: S,
  handler: (args: z.infer<S>) => McpToolResult | Promise<McpToolResult>,
): void {
  // The SDK resolves the shape of the arguments from the schema at the call
  // site. The cast keeps that resolution at the tool itself, where the schema
  // is known.
  const register = server.registerTool as unknown as (
    toolName: string,
    config: { description: string; inputSchema: S },
    callback: (args: z.infer<S>) => McpToolResult | Promise<McpToolResult>,
  ) => unknown;
  register.call(server, name, { description, inputSchema: schema }, handler);
}

export function ok(data: unknown): McpToolResult {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
}

export function fail(message: string, code = 'mcp_error', details?: unknown): McpToolResult {
  const error: Record<string, unknown> = { code, message };
  if (details !== undefined) error.details = details;
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify({ error }) }],
  };
}

/** The refusal of a tool, with the code the caller reports. */
export class McpToolError extends Error {
  constructor(message: string, readonly code: string, readonly status = 400) {
    super(message);
    this.name = 'McpToolError';
  }
}

/**
 * The live principal of a request.
 *
 * The account is read again, so a deactivated account, a suspended workspace
 * and a moved account are all refused before the tool works.
 */
export function currentPrincipal(db: McpDeps['db'], principal: McpPrincipal): McpPrincipal {
  return livePrincipal(db, principal);
}

/** Checks the scope of the token and the role of the account. */
export function authorize(
  principal: McpPrincipal,
  scope: McpScopeName,
  role: 'owner' | 'admin' | 'editor' | 'viewer',
): void {
  assertScope(principal, scope);
  assertRole(principal, role);
}

/** Records the outcome of a tool call. */
export function audit(
  deps: McpDeps,
  principal: McpPrincipal,
  toolName: string,
  outcome: string,
  details: Record<string, unknown>,
): void {
  recordMcpAudit(deps.db, {
    workspaceId: principal.scope.workspaceId,
    accountId: principal.user.id,
    issuer: principal.identity.issuer,
    subject: principal.identity.subject,
    clientId: principal.identity.clientId,
    toolName,
    outcome,
    details,
  });
}

/**
 * Runs a tool and turns a refusal into an answer the assistant can read.
 *
 * The error of a tool is a refusal with a code, never a crash of the server.
 */
export async function run(
  action: () => Promise<McpToolResult> | McpToolResult,
): Promise<McpToolResult> {
  try {
    return await action();
  } catch (error) {
    const candidate = error as { message?: string; code?: string; status?: number; details?: unknown };
    return fail(
      candidate?.message ?? 'The request failed.',
      candidate?.code ?? 'mcp_error',
      candidate?.details,
    );
  }
}

/** Registers the tools of the connector on the MCP server. */
export type ToolRegistrar = (server: McpServer) => void;
