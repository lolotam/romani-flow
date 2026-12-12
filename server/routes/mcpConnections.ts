import { Router } from 'express';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/connection.js';
import { tenantOf } from '../middleware/auth.js';
import { getMcpRuntimeConfig } from '../mcp/config.js';
import { listGrantHistory, mcpConnectionsSetup } from '../mcp/connections.js';

/**
 * The grant history of the assistants of a workspace.
 *
 * The route belongs to the session of the application, not to the bearer of
 * the MCP endpoint: a token of an assistant never reads the history, and the
 * history of a workspace never crosses into another one.
 *
 * The answer carries the state of a grant, never the identity behind it: no
 * subject, no raw id, no token and no name that a client supplied.
 */

/** A page is a positive whole number, and nothing else is accepted. */
const PAGE_PATTERN = /^[1-9][0-9]*$/;

/**
 * The page of a request.
 *
 * Only the page may be given. A filter, a limit or an override of the
 * workspace is refused instead of ignored, so a caller cannot widen the
 * answer it receives.
 */
function readPage(query: unknown): number | null {
  const entries = Object.entries((query ?? {}) as Record<string, unknown>);
  for (const [key, value] of entries) {
    if (key !== 'page') return null;
    if (typeof value !== 'string') return null;
    if (!PAGE_PATTERN.test(value)) return null;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) return null;
    return parsed;
  }
  return 1;
}

export function createMcpConnectionsRouter(config: AppConfig, db: Db): Router {
  const router = Router();
  const runtime = getMcpRuntimeConfig(config);

  router.get('/', (req, res) => {
    // The history of an account is private and never cached.
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Pragma', 'no-cache');

    const role = req.user?.role;
    if (role !== 'owner' && role !== 'admin' && role !== 'editor' && role !== 'viewer') {
      res.status(403).json({
        data: null,
        error: { message: 'This account may not read the MCP connections.', code: 'forbidden' },
      });
      return;
    }

    const page = readPage(req.query);
    if (page === null) {
      res.status(400).json({
        data: null,
        error: { message: 'The requested page is not valid.', code: 'invalid_page' },
      });
      return;
    }

    // An owner and the legacy administrator see the whole workspace. Every
    // other member sees only its own grants.
    const workspaceWide = role === 'owner' || role === 'admin';
    const scope = {
      workspaceId: tenantOf(req).workspaceId,
      accountId: workspaceWide ? null : req.user!.id,
    };

    try {
      const { items, hasMore } = listGrantHistory(db, runtime, scope, page);
      res.json({
        data: {
          enabled: runtime.enabled,
          setup: runtime.enabled ? mcpConnectionsSetup(runtime) : null,
          visibility: workspaceWide ? 'workspace' : 'self',
          items,
          hasMore,
        },
        error: null,
      });
    } catch {
      // A failed read is its own answer: it never falls back to an empty
      // history that would look like a workspace without grants.
      res.status(500).json({
        data: null,
        error: { message: 'The MCP connections could not be read.', code: 'mcp_history_unavailable' },
      });
    }
  });

  return router;
}
