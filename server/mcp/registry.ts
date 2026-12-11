import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerDocumentTools } from './documentTools.js';
import { registerSettingsTools } from './settingsTools.js';
import { registerWhatsAppTools } from './whatsappTools.js';
import type { McpDeps, McpPrincipal } from './types.js';

/**
 * The tools of the Romani MCP connector.
 *
 * The server is built for one principal, so every tool of it works for the
 * account of the identity link that was verified for the request.
 */
export function buildMcpServer(principal: McpPrincipal, deps: McpDeps): McpServer {
  const server = new McpServer({ name: 'romani-mcp', version: '1.0.0' });

  registerDocumentTools(server, principal, deps);
  registerSettingsTools(server, principal, deps);
  registerWhatsAppTools(server, principal, deps);

  return server;
}
