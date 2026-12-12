import { Router } from 'express';
import type { AppConfig } from '../config.js';
import { getMcpRuntimeConfig, mcpAuthorizationServerMetadata, mcpResourceMetadata } from './config.js';

/**
 * The discovery documents of the connector.
 *
 * They sit at the path that belongs to the resource and to the issuer, so a
 * client finds them next to what it asked for. The old locations stay as
 * aliases inside the connector itself.
 *
 * While the connector is off, the paths answer 404 instead of the page of the
 * application: a document that does not exist must never look like one.
 */

/** The path of a target of the deployment, with a safe default. */
function pathOf(target: string, fallback: string): string {
  try {
    const path = new URL(target).pathname.replace(/\/+$/, '');
    return path || fallback;
  } catch {
    return fallback;
  }
}

export function createMcpDiscoveryRouter(config: AppConfig): Router {
  const router = Router();
  const runtime = getMcpRuntimeConfig(config);
  const resourcePath = pathOf(runtime.resource, '/api/mcp');
  const issuerPath = pathOf(runtime.issuer, '/api/mcp/oauth');

  if (!runtime.enabled) {
    const notFound = (_req: unknown, res: { status: (code: number) => { json: (body: unknown) => void } }) => {
      res.status(404).json({ error: 'not_found' });
    };
    router.get(`/.well-known/oauth-protected-resource${resourcePath}`, notFound);
    router.get(`/.well-known/oauth-authorization-server${issuerPath}`, notFound);
    return router;
  }

  router.get(`/.well-known/oauth-protected-resource${resourcePath}`, (_req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin' });
    res.json(mcpResourceMetadata(runtime));
  });

  router.get(`/.well-known/oauth-authorization-server${issuerPath}`, (_req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin' });
    res.json(mcpAuthorizationServerMetadata(runtime));
  });

  return router;
}
