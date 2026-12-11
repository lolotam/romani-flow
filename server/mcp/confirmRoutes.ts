import { Router, type Request } from 'express';
import express from 'express';
import type { Db } from '../db/connection.js';
import type { AppConfig } from '../config.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { readSession, sessionToken } from '../middleware/auth.js';
import { MCP_CSRF_COOKIE, isSameOrigin, issueCsrfToken, verifyCsrfToken } from './csrf.js';
import { claimConfirmation, expireIfNeeded, getConfirmationByToken } from './confirmation.js';
import { canConfirmMessage, dispatchAndFinalize } from './dispatch.js';
import { errorPage, escapeHtml, page } from './html.js';
import type { McpDeps } from './types.js';
import { getWorkspaceInstance } from '../whatsapp/instance.js';

/**
 * The browser page that confirms a WhatsApp message.
 *
 * The link of the confirmation is not enough to send: the page is opened by the
 * account the message belongs to, in that account's session, and the request
 * carries the proof of the page Romani rendered. The message is sent once, and
 * the state of the confirmation is durable, so a reload never sends it twice.
 */
export function createMcpConfirmationRouter(config: AppConfig, db: Db, deps: McpDeps): Router {
  const router = Router();

  const sessionOf = (req: Request): { id: string; token: string } | null => {
    const session = readSession(config, req);
    const token = sessionToken(config, req);
    if (!session || !token) return null;
    return { id: session.id, token };
  };

  router.get('/confirm/:id', (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const row = getConfirmationByToken(db, String(req.params.id), token);
    if (!row) {
      res.status(404).type('html').send(errorPage('Confirmation not found', 'This confirmation is not known.'));
      return;
    }

    const session = sessionOf(req);
    if (!session) {
      res.status(401).type('html').send(
        errorPage('Sign in required', 'Sign in to Romani as the account that prepared this message, then open the link again.'),
      );
      return;
    }
    if (session.id !== row.account_id) {
      res.status(403).type('html').send(
        errorPage('Not allowed', 'This confirmation belongs to another account.'),
      );
      return;
    }

    const current = expireIfNeeded(db, row);
    if (current.status !== 'pending') {
      res.type('html').send(
        page(
          'WhatsApp confirmation',
          `<h1>WhatsApp confirmation</h1><p>Status: <strong>${escapeHtml(current.status)}</strong></p>`,
        ),
      );
      return;
    }
    if (canConfirmMessage(db, current)) {
      res.status(403).type('html').send(errorPage('Not allowed', 'This confirmation is no longer available.'));
      return;
    }

    const csrf = issueCsrfToken(config.mcpActionSecret, session.id, session.token);
    res.cookie(MCP_CSRF_COOKIE, csrf, {
      httpOnly: false,
      sameSite: 'strict',
      secure: config.env === 'production',
      maxAge: 30 * 60 * 1000,
      path: '/',
    });

    res.type('html').send(
      page(
        'Confirm WhatsApp message',
        `<h1>Confirm WhatsApp message</h1>
         <p>This sends one WhatsApp message from your connected Romani workspace. Nothing is sent until you confirm.</p>
         <p><strong>Recipient:</strong> ${escapeHtml(current.recipient_label)} (${escapeHtml(current.recipient_phone)})</p>
         <p><strong>Message:</strong></p>
         <pre>${escapeHtml(current.message_text)}</pre>
         <form method="post" action="/api/mcp/confirm/${encodeURIComponent(current.id)}?token=${encodeURIComponent(token)}">
           <input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}" />
           <button type="submit">Confirm and send</button>
         </form>`,
      ),
    );
  });

  router.post(
    '/confirm/:id',
    express.urlencoded({ extended: false }),
    asyncHandler(async (req, res) => {
      const token = typeof req.query.token === 'string' ? req.query.token : '';
      const row = getConfirmationByToken(db, String(req.params.id), token);
      if (!row) {
        res.status(404).type('html').send(errorPage('Confirmation not found', 'This confirmation is not known.'));
        return;
      }

      const session = sessionOf(req);
      if (!session) {
        res.status(401).type('html').send(
          errorPage('Sign in required', 'Sign in to Romani as the account that prepared this message, then confirm again.'),
        );
        return;
      }
      if (session.id !== row.account_id) {
        res.status(403).type('html').send(
          errorPage('Not allowed', 'This confirmation belongs to another account.'),
        );
        return;
      }
      if (!isSameOrigin(req.headers.origin, req.headers.host)) {
        res.status(403).type('html').send(
          errorPage('Request refused', 'The request did not come from this Romani installation.'),
        );
        return;
      }
      const field = (req.body ?? {}) as Record<string, unknown>;
      const presented = typeof field.csrf_token === 'string' ? field.csrf_token : '';
      const cookie = req.cookies?.[MCP_CSRF_COOKIE];
      if (
        !presented ||
        typeof cookie !== 'string' ||
        presented !== cookie ||
        !verifyCsrfToken(config.mcpActionSecret, presented, session.id, session.token)
      ) {
        res.status(403).type('html').send(
          errorPage('Request refused', 'The confirmation form is no longer valid. Open the link again.'),
        );
        return;
      }

      // The approval is claimed before the provider is called, so the message
      // is sent at most once.
      const scope = { workspaceId: row.workspace_id, accountId: row.account_id };
      const instance = getWorkspaceInstance(db, scope.workspaceId, config.whatsapp.instance);
      const runtime = deps.reminders.forWorkspace(scope, instance);
      const outcome = await runtime.coordinator.runExclusive(async () => {
        const claimed = claimConfirmation(db, row.id);
        if (!claimed?.claimed) return { claimed, result: null };
        return { claimed, result: await dispatchAndFinalize(deps, claimed.row) };
      });
      const { claimed, result } = outcome;
      if (!claimed) {
        res.status(404).type('html').send(errorPage('Confirmation not found', 'This confirmation is not known.'));
        return;
      }
      if (!result) {
        res.type('html').send(
          page(
            'WhatsApp confirmation',
            `<h1>WhatsApp confirmation</h1><p>Status: <strong>${escapeHtml(claimed.row.status)}</strong></p>`,
          ),
        );
        return;
      }

      if (result.status === 'accepted') {
        res.type('html').send(page('WhatsApp confirmation', '<h1>Message sent</h1><p>The WhatsApp message was sent.</p>'));
        return;
      }
      if (result.status === 'unknown') {
        res
          .status(202)
          .type('html')
          .send(
            page(
              'WhatsApp confirmation',
              '<h1>Send result unknown</h1><p>The provider did not confirm the delivery. The message was not sent again.</p>',
            ),
          );
        return;
      }
      res
        .status(409)
        .type('html')
        .send(
          page(
            'WhatsApp confirmation',
            `<h1>The message was not sent</h1><p>${escapeHtml(result.failureCode ?? 'refused')}</p>`,
          ),
        );
    }),
  );

  return router;
}
