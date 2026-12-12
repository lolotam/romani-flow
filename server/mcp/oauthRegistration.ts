import express, { type Request, type Response } from 'express';
import type { Db } from '../db/connection.js';
import { registerOAuthClient, validateRedirectUri } from './clients.js';
import { parseScopes } from './identity.js';
import type { McpRuntimeConfig } from './config.js';
import { hostedProfileForRedirects, type McpHostedProfile } from './profiles.js';
import { isOnlyValue, publicClient } from './oauthParams.js';

/**
 * The registration of a client.
 *
 * A client that names its id is enrolled against the exact callback set of
 * the deployment. A client that names no id may only enroll when the
 * deployment opened that flow for one hosted profile, and it receives the
 * public id of that profile. Nothing else is accepted, and the metadata a
 * client submits is never stored.
 */

/**
 * The hosted profile a registration without a client id may use.
 *
 * The callback set of the request has to be exactly the callback set of one
 * profile, and that profile has to allow a registration without a client id.
 */
function dcrProfileFor(
  runtime: McpRuntimeConfig,
  redirectUris: readonly string[],
): McpHostedProfile | null {
  const profile = hostedProfileForRedirects(redirectUris);
  if (!profile) return null;
  const active = runtime.hostedProfiles.find((entry) => entry.clientId === profile.clientId);
  return active && active.modes.includes('dcr') ? profile : null;
}

export function createRegistrationHandler(
  db: Db,
  runtime: McpRuntimeConfig,
): (req: Request, res: Response) => void {
  return (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;

    const refuse = (description: string, code = 'invalid_client_metadata') => {
      res.status(400).json({ error: code, error_description: description });
    };

    // The flow of the request decides what it may ask for.
    const grantTypes = body.grant_types;
    if (grantTypes !== undefined && !isOnlyValue(grantTypes, 'authorization_code')) {
      refuse('Only the authorization code grant is supported.');
      return;
    }
    const responseTypes = body.response_types;
    if (responseTypes !== undefined && !isOnlyValue(responseTypes, 'code')) {
      refuse('Only the response type code is supported.');
      return;
    }
    const scope = body.scope;
    if (scope !== undefined) {
      if (typeof scope !== 'string') {
        refuse('The requested scope is not valid.');
        return;
      }
      const requested = scope.trim().split(/\s+/).filter(Boolean);
      const allowed = new Set<string>(parseScopes(requested.join(' ')));
      if (requested.some((entry) => !allowed.has(entry))) {
        refuse('The request includes an unsupported scope.');
        return;
      }
    }
    const authMethod = body.token_endpoint_auth_method;

    const rawUris = body.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0) {
      refuse('The registration needs at least one redirect URI.');
      return;
    }
    const redirectUris: string[] = [];
    for (const raw of rawUris) {
      const uri = validateRedirectUri(raw);
      if (!uri) {
        refuse('A redirect URI is not a valid absolute URI.', 'invalid_redirect_uri');
        return;
      }
      if (!redirectUris.includes(uri)) redirectUris.push(uri);
    }
    if (redirectUris.length !== rawUris.length) {
      refuse('The redirect URIs must not repeat.', 'invalid_redirect_uri');
      return;
    }

    if (!Object.hasOwn(body, 'client_id')) {
      // A registration without an id. Only an opted-in hosted profile takes
      // it, and only with its own exact callback set.
      if (authMethod !== 'none') {
        refuse('A registration without a client id needs token_endpoint_auth_method "none".');
        return;
      }
      const profile = dcrProfileFor(runtime, redirectUris);
      if (!profile) {
        refuse('The registration does not match an approved hosted profile.');
        return;
      }
      const client = registerOAuthClient(db, {
        clientId: profile.clientId,
        clientName: null,
        redirectUris: [...profile.redirectUris],
      });
      if (client.revoked_at) {
        res.status(409).json({ error: 'invalid_client_metadata' });
        return;
      }
      res.status(201).json(publicClient(client.client_id, client.redirect_uris));
      return;
    }

    // A registration that names its id. The id has to be one the deployment
    // approved, with exactly the callback set of the deployment.
    const clientId = typeof body.client_id === 'string' ? body.client_id.trim() : '';
    if (!clientId) {
      refuse('The client id is not allowed.');
      return;
    }
    if (authMethod !== undefined && authMethod !== 'none') {
      refuse('Only public clients are supported.');
      return;
    }
    const approvedUris = runtime.clientRedirectUris.get(clientId);
    if (!approvedUris) {
      refuse('The client id is not allowed.');
      return;
    }
    if (redirectUris.length !== approvedUris.length || !redirectUris.every((uri) => approvedUris.includes(uri))) {
      refuse('The redirect URIs must match the configured client registration.', 'invalid_redirect_uri');
      return;
    }

    const client = registerOAuthClient(db, { clientId, clientName: null, redirectUris });
    if (client.revoked_at || client.redirect_uris.length !== approvedUris.length ||
        !client.redirect_uris.every((uri) => approvedUris.includes(uri))) {
      res.status(409).json({ error: 'invalid_client_metadata' });
      return;
    }
    res.status(201).json(publicClient(client.client_id, client.redirect_uris));
  };
}

/** The body parser of the registration. */
export const registrationBody = express.json({ limit: '32kb' });
