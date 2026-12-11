import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { listRows } from '../repositories/base.js';
import { getWorkspaceInstance } from '../whatsapp/instance.js';
import { getBoolean } from '../repositories/settings.js';
import { createWhatsAppConfirmation, getWhatsAppConfirmationStatus } from './confirmation.js';
import { audit, authorize, currentPrincipal, defineTool, ok, run } from './tools.js';
import type { McpDeps, McpPrincipal } from './types.js';

/**
 * The WhatsApp tools of the connector.
 *
 * None of them sends a message. A tool prepares a confirmation and returns the
 * link of the browser page, and the message is only sent when a human
 * confirms it there. A recipient that is added is disabled, so it cannot
 * receive anything before it is enabled on purpose.
 */

export function registerWhatsAppTools(
  server: McpServer,
  principal: McpPrincipal,
  deps: McpDeps,
): void {
  const { db, config, reminders } = deps;

  defineTool(server,
    'list_whatsapp_recipients',
    'List the WhatsApp recipients of the workspace.',
    z.object({}).strict(),
    async () =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'whatsapp.read', 'owner');
        const rows = listRows(db, p.scope, 'whatsapp_recipients', {
          limit: 200,
          offset: 0,
          order: { field: 'created_at', direction: 'desc' },
        });
        return ok({ items: rows });
      }),
  );

  defineTool(server,
    'add_whatsapp_recipient',
    'Add a WhatsApp recipient. A new recipient is disabled until it is enabled.',
    z.object({
      label: z.string().trim().min(1).max(100),
      phone: z.string().trim().min(6).max(40),
    }).strict(),
    async ({ label, phone }) =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'whatsapp.write', 'owner');
        const instance = getWorkspaceInstance(db, p.scope.workspaceId, reminders.instance);
        const runtime = reminders.forWorkspace(p.scope, instance);
        const id = await runtime.mutate(() => {
          authorize(currentPrincipal(db, p), 'whatsapp.write', 'owner');
          return runtime.store.saveRecipient({ label, phone, enabled: false });
        });
        audit(deps, p, 'add_whatsapp_recipient', 'ok', { id });
        const rows = listRows(db, p.scope, 'whatsapp_recipients', {
          filters: [{ field: 'id', operator: 'eq', value: id }],
        });
        return ok({ item: rows[0] ?? { id, label, phone, enabled: 0 } });
      }),
  );

  defineTool(server,
    'update_whatsapp_recipient',
    'Update a WhatsApp recipient of the workspace.',
    z.object({
      id: z.string().trim().min(1),
      label: z.string().trim().min(1).max(100).optional(),
      phone: z.string().trim().min(6).max(40).optional(),
      enabled: z.boolean().optional(),
    }).strict(),
    async ({ id, ...patch }) =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'whatsapp.write', 'owner');
        const instance = getWorkspaceInstance(db, p.scope.workspaceId, reminders.instance);
        const runtime = reminders.forWorkspace(p.scope, instance);
        await runtime.mutate(() => {
          authorize(currentPrincipal(db, p), 'whatsapp.write', 'owner');
          return runtime.store.saveRecipient(patch, id);
        });
        audit(deps, p, 'update_whatsapp_recipient', 'ok', { id });
        const rows = listRows(db, p.scope, 'whatsapp_recipients', {
          filters: [{ field: 'id', operator: 'eq', value: id }],
        });
        return ok({ item: rows[0] ?? null });
      }),
  );

  defineTool(server,
    'prepare_whatsapp_message',
    'Prepare a WhatsApp message and return the link of the confirmation. Nothing is sent.',
    z.object({
      recipient_id: z.string().trim().min(1),
      text: z.string().trim().min(1).max(2000),
    }).strict(),
    async ({ recipient_id, text }) =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'whatsapp.send.confirmation', 'owner');
        const instance = getWorkspaceInstance(db, p.scope.workspaceId, reminders.instance);
        const confirmation = await reminders.forWorkspace(p.scope, instance).coordinator.runExclusive(() => {
          authorize(currentPrincipal(db, p), 'whatsapp.send.confirmation', 'owner');
          if (!getBoolean(db, p.scope, 'whatsapp.enabled')) {
            throw Object.assign(new Error('WhatsApp sending is disabled.'), { code: 'whatsapp_disabled' });
          }
          return createWhatsAppConfirmation(db, config, p, recipient_id, text);
        });
        audit(deps, p, 'prepare_whatsapp_message', 'ok', {
          confirmation_id: confirmation.confirmationId,
        });
        return ok(confirmation);
      }),
  );

  defineTool(server,
    'get_whatsapp_confirmation_status',
    'Read the status of a prepared WhatsApp message.',
    z.object({ confirmation_id: z.string().trim().min(1) }).strict(),
    async ({ confirmation_id }) =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'whatsapp.read', 'owner');
        return ok(getWhatsAppConfirmationStatus(db, p, confirmation_id));
      }),
  );
}
