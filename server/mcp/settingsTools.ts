import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getStringList, readAllSettings, setSettings, type SettingValue } from '../repositories/settings.js';
import { collectSettings, MCP_READABLE_SETTINGS, MCP_WRITABLE_SETTINGS } from '../services/settingsRules.js';
import { getWorkspaceInstance } from '../whatsapp/instance.js';
import { audit, authorize, currentPrincipal, defineTool, ok, run } from './tools.js';
import type { McpDeps, McpPrincipal } from './types.js';

/**
 * The settings tools of the connector.
 *
 * The settings are validated by the same rules the application uses, and they
 * are written through the same coordinator, so a write through the assistant
 * cannot leave a configuration behind that the application would refuse.
 *
 * Only the keys of the reminder configuration are reachable. The schedule is a
 * platform setting, and the extraction selection needs a live proof against a
 * provider, so neither of them can be written from here.
 */

const WRITABLE = new Set(MCP_WRITABLE_SETTINGS);
const READABLE = new Set(MCP_READABLE_SETTINGS);

const settingsSchema = z
  .object({
    'whatsapp.enabled': z.boolean().optional(),
    'whatsapp.language': z.enum(['ar', 'en']).optional(),
    'email.enabled': z.boolean().optional(),
    'email.recipients': z.array(z.string()).optional(),
    'email.cc': z.array(z.string()).optional(),
    'email.from_name': z.string().max(100).optional(),
    'email.language': z.enum(['ar', 'en']).optional(),
    'email.notification_intervals': z.array(z.string()).optional(),
    expiry_warning_days: z.number().optional(),
    'cron.enabled': z.boolean().optional(),
    'cron.days': z.number().optional(),
    'cron.include_employees': z.boolean().optional(),
    'cron.include_documents': z.boolean().optional(),
    // The settings the connector may not write are part of the schema, so the
    // assistant receives a refusal that names them instead of an unknown field.
    'cron.schedule': z.string().optional(),
    'ai_extraction.enabled': z.boolean().optional(),
    'ai_extraction.provider': z.string().optional(),
    'ai_extraction.model': z.string().optional(),
  })
  .strict();

/** The settings of a workspace that the connector may show. */
export function readableSettings(
  settings: Record<string, SettingValue>,
): Record<string, SettingValue> {
  const out: Record<string, SettingValue> = {};
  for (const key of READABLE) {
    if (key in settings) out[key] = settings[key];
  }
  return out;
}

export function registerSettingsTools(
  server: McpServer,
  principal: McpPrincipal,
  deps: McpDeps,
): void {
  const { db, reminders } = deps;

  defineTool(server,
    'get_reminder_settings',
    'Read the reminder settings of the workspace.',
    z.object({}).strict(),
    async () =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'settings.read', 'owner');
        return ok({ settings: readableSettings(readAllSettings(db, p.scope)) });
      }),
  );

  defineTool(server,
    'update_reminder_settings',
    'Update the reminder settings of the workspace.',
    settingsSchema,
    async (args) =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'settings.write', 'owner');

        const requested = Object.fromEntries(
          Object.entries(args).filter(([, value]) => value !== undefined),
        ) as Record<string, unknown>;

        // The same validators the application uses decide what is accepted.
        const { accepted, rejected } = collectSettings(requested, {
          allow: (key) => WRITABLE.has(key),
        });
        if (rejected.length > 0) {
          throw Object.assign(new Error('The settings were not saved because some values are not valid.'), {
            code: 'invalid_settings',
            status: 400,
            details: { rejected },
          });
        }
        if (Object.keys(accepted).length === 0) {
          throw Object.assign(new Error('No settings were provided.'), { code: 'invalid_body', status: 400 });
        }

        const instance = getWorkspaceInstance(db, p.scope.workspaceId, reminders.instance);
        const tenantReminders = reminders.forWorkspace(p.scope, instance);
        await tenantReminders.saveSettings(p.scope, accepted, () => {
          authorize(currentPrincipal(db, p), 'settings.write', 'owner');
        });

        audit(deps, p, 'update_reminder_settings', 'ok', { keys: Object.keys(accepted) });
        return ok({ settings: readableSettings(readAllSettings(db, p.scope)) });
      }),
  );

  defineTool(server,
    'get_email_settings',
    'Read the email settings of the workspace.',
    z.object({}).strict(),
    async () =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'settings.read', 'owner');
        const settings = readAllSettings(db, p.scope);
        return ok({
          email: {
            enabled: settings['email.enabled'],
            recipients: settings['email.recipients'],
            cc: settings['email.cc'],
            from_name: settings['email.from_name'],
            language: settings['email.language'],
            notification_intervals: settings['email.notification_intervals'],
          },
        });
      }),
  );

  defineTool(server,
    'update_email_settings',
    'Update the email settings of the workspace.',
    z
      .object({
        enabled: z.boolean().optional(),
        language: z.enum(['ar', 'en']).optional(),
        from_name: z.string().max(100).optional(),
        notification_intervals: z.array(z.string()).optional(),
      })
      .strict(),
    async (args) =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'settings.write', 'owner');

        const requested: Record<string, unknown> = {};
        if (args.enabled !== undefined) requested['email.enabled'] = args.enabled;
        if (args.language !== undefined) requested['email.language'] = args.language;
        if (args.from_name !== undefined) requested['email.from_name'] = args.from_name;
        if (args.notification_intervals !== undefined) {
          requested['email.notification_intervals'] = args.notification_intervals;
        }

        const { accepted, rejected } = collectSettings(requested, { allow: (key) => WRITABLE.has(key) });
        if (rejected.length > 0) {
          throw Object.assign(new Error('The settings were not saved because some values are not valid.'), {
            code: 'invalid_settings',
            status: 400,
            details: { rejected },
          });
        }
        if (Object.keys(accepted).length === 0) {
          throw Object.assign(new Error('No settings were provided.'), { code: 'invalid_body', status: 400 });
        }

        const instance = getWorkspaceInstance(db, p.scope.workspaceId, reminders.instance);
        await reminders.forWorkspace(p.scope, instance).saveSettings(p.scope, accepted, () => {
          authorize(currentPrincipal(db, p), 'settings.write', 'owner');
        });

        audit(deps, p, 'update_email_settings', 'ok', { keys: Object.keys(accepted) });
        const settings = readAllSettings(db, p.scope);
        return ok({
          email: {
            enabled: settings['email.enabled'],
            recipients: settings['email.recipients'],
            cc: settings['email.cc'],
            from_name: settings['email.from_name'],
            language: settings['email.language'],
            notification_intervals: settings['email.notification_intervals'],
          },
        });
      }),
  );

  defineTool(server,
    'add_email_recipient',
    'Add an address to the recipients of the reminders.',
    z.object({ email: z.string().trim().email() }).strict(),
    async ({ email }) =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'settings.write', 'owner');

        const value = email.trim().toLowerCase();
        const instance = getWorkspaceInstance(db, p.scope.workspaceId, reminders.instance);
        const tenantReminders = reminders.forWorkspace(p.scope, instance);

        // The list is read and written under the coordinator, so a recipient
        // that was added in the meantime is not lost.
        await tenantReminders.mutate(() => {
          authorize(currentPrincipal(db, p), 'settings.write', 'owner');
          const list = getStringList(db, p.scope, 'email.recipients');
          if (!list.some((entry) => entry.toLowerCase() === value)) list.push(value);
          setSettings(db, p.scope, { 'email.recipients': list });
        });

        audit(deps, p, 'add_email_recipient', 'ok', { email: value });
        return ok({ recipients: getStringList(db, p.scope, 'email.recipients') });
      }),
  );
}
