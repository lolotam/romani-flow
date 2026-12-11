import { z } from 'zod';
import type { Db } from '../db/connection.js';
import type { AppConfig } from '../config.js';
import type { DocumentService } from '../services/documentService.js';
import { documentStatus, normalizeDate } from '../utils/dates.js';
import { getNumber } from '../repositories/settings.js';
import type { StorageService } from '../services/storageService.js';
import type { WhatsAppReminders } from '../notifications/whatsapp/service.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { listRows, insertRow, updateRow, type Row } from '../repositories/base.js';
import { getStringList, readAllSettings, setSettings } from '../repositories/settings.js';
import { atomic } from '../notifications/whatsapp/repository.js';
import { normalizeWhatsAppPhone } from '../notifications/whatsapp/phone.js';

import { assertRole, assertScope, livePrincipal } from './identity.js';
import { recordMcpAudit } from './audit.js';
import type { McpPrincipal } from './types.js';
import { createUploadHandoff, getOwnedUploadedHandoff, markUploadHandoffConsumed } from './uploadHandoff.js';
import { createWhatsAppConfirmation, getWhatsAppConfirmationStatus } from './confirmation.js';

type Deps = {
  config: AppConfig;
  db: Db;
  documents: DocumentService;
  storage: StorageService;
  reminders: WhatsAppReminders;
};

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
}
function fail(message: string, code = 'mcp_error') {
  return { isError: true as const, content: [{ type: 'text' as const, text: JSON.stringify({ error: { code, message } }) }] };
}

function safeSettings(settings: Record<string, unknown>) {
  const allow = new Set([
    'whatsapp.enabled', 'whatsapp.language',
    'email.enabled', 'email.recipients', 'email.cc', 'email.from_name', 'email.language', 'email.notification_intervals',
    'expiry_warning_days', 'cron.enabled', 'cron.days', 'cron.include_employees', 'cron.include_documents',
  ]);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(settings)) if (allow.has(k)) out[k] = v;
  return out;
}

export function buildMcpServer(principal: McpPrincipal, deps: Deps): McpServer {
  const { db, config, documents } = deps;
  const server = new McpServer({ name: 'romani-mcp', version: '1.0.0' });

  server.tool('list_documents', 'List workspace documents visible to the current user.', {
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(100000).optional(),
  }, async ({ limit, offset }) => {
    try {
      const p = livePrincipal(db, principal);
      assertScope(p, 'documents.read');
      const rows = listRows(db, p.scope, 'documents', { limit: limit ?? 50, offset: offset ?? 0, order: { field: 'created_at', direction: 'desc' } });
      recordMcpAudit(db, { workspaceId: p.scope.workspaceId, accountId: p.user.id, issuer: p.identity.issuer, subject: p.identity.subject, clientId: p.identity.clientId, toolName: 'list_documents', outcome: 'ok', details: { count: rows.length } });
      return ok({ items: rows });
    } catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('get_document_fields', 'Return allowed document creation fields and catalog options.', {}, async () => {
    try {
      const p = livePrincipal(db, principal); assertScope(p, 'documents.read');
      const [companies, employees, documentTypes, ministries] = ['companies','employees','document_types','ministries'].map((t) => listRows(db, p.scope, t, { limit: 500, offset: 0 }));
      return ok({
        fields: ['beneficiary_type','company_id','employee_id','entity_name','document_type_id','ministry_id','title','document_number','issue_date','expiry_date','notes'],
        beneficiary_types: ['company','employee'],
        companies, employees, document_types: documentTypes, ministries,
      });
    } catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('create_category', 'Create a document type category.', {
    name: z.string().trim().min(1).max(120),
    name_ar: z.string().trim().min(1).max(120),
  }, async ({ name, name_ar }) => {
    try {
      const p = livePrincipal(db, principal); assertScope(p, 'documents.write'); assertRole(p, 'editor');
      const row = insertRow(db, p.scope, 'document_types', { name, name_ar });
      recordMcpAudit(db, { workspaceId: p.scope.workspaceId, accountId: p.user.id, issuer: p.identity.issuer, subject: p.identity.subject, clientId: p.identity.clientId, toolName: 'create_category', outcome: 'ok', details: { id: row.id } });
      return ok({ item: row });
    } catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('prepare_document_upload', 'Create a browser upload handoff for one file.', {
    file_name: z.string().trim().min(1).max(255),
    mime_type: z.string().trim().min(1).max(255),
    size_bytes: z.number().int().min(1).max(config.maxUploadBytes),
  }, async (args) => {
    try {
      const p = livePrincipal(db, principal); assertScope(p, 'documents.write'); assertRole(p, 'editor');
      const handoff = createUploadHandoff(db, config, p, args);
      recordMcpAudit(db, { workspaceId: p.scope.workspaceId, accountId: p.user.id, issuer: p.identity.issuer, subject: p.identity.subject, clientId: p.identity.clientId, toolName: 'prepare_document_upload', outcome: 'ok', details: { handoff_id: handoff.handoffId } });
      return ok(handoff);
    } catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('create_document', 'Create a document using an existing validated staged upload handoff.', {
    upload_handoff_id: z.string().trim().min(1),
    beneficiary_type: z.enum(['company','employee']),
    company_id: z.string().trim().min(1).optional().nullable(),
    employee_id: z.string().trim().min(1).optional().nullable(),
    entity_name: z.string().trim().max(200).optional().nullable(),
    document_type_id: z.string().trim().min(1),
    ministry_id: z.string().trim().min(1),
    title: z.string().trim().min(1).max(500),
    document_number: z.string().trim().max(200).optional().nullable(),
    issue_date: z.string().trim().optional().nullable(),
    expiry_date: z.string().trim().optional().nullable(),
    notes: z.string().trim().max(5000).optional().nullable(),
  }, async (args) => {
    try {
      const p = livePrincipal(db, principal); assertScope(p, 'documents.write'); assertRole(p, 'editor');
      const upload = getOwnedUploadedHandoff(db, p, args.upload_handoff_id);
      const payload: Row = {
        beneficiary_type: args.beneficiary_type,
        company_id: args.company_id ?? null,
        employee_id: args.employee_id ?? null,
        entity_name: args.entity_name ?? null,
        document_type_id: args.document_type_id,
        ministry_id: args.ministry_id,
        title: args.title,
        document_number: args.document_number ?? null,
        issue_date: args.issue_date ?? null,
        expiry_date: args.expiry_date ?? null,
        notes: args.notes ?? null,
        upload_id: upload.uploadId,
      };
      const warningDays = getNumber(db, p.scope, 'expiry_warning_days', 30);
      const statusFor = (expiry: string | null) => documentStatus(expiry, warningDays);
      if ('expiry_date' in payload) payload.expiry_date = normalizeDate(payload.expiry_date);
      const created = await documents.createDocument(p.scope, payload, statusFor, { uploadOwner: { userId: p.user.id, scope: 'mcp:' + args.upload_handoff_id } });
      markUploadHandoffConsumed(db, p, args.upload_handoff_id);
      recordMcpAudit(db, { workspaceId: p.scope.workspaceId, accountId: p.user.id, issuer: p.identity.issuer, subject: p.identity.subject, clientId: p.identity.clientId, toolName: 'create_document', outcome: 'created', details: { document_id: created?.id ?? null, upload_handoff_id: args.upload_handoff_id } });
      return ok({ item: created });
    } catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('get_reminder_settings', 'Read safe reminder settings.', {}, async () => {
    try { const p = livePrincipal(db, principal); assertScope(p,'settings.read'); assertRole(p,'owner'); return ok({ settings: safeSettings(readAllSettings(db, p.scope) as Record<string,unknown>) }); }
    catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('update_reminder_settings', 'Update allowed reminder settings.', {
    settings: z.object({
      email_enabled: z.boolean().optional(),
      whatsapp_enabled: z.boolean().optional(),
      whatsapp_language: z.enum(['ar','en']).optional(),
      email_language: z.enum(['ar','en']).optional(),
      expiry_warning_days: z.number().int().min(1).max(365).optional(),
      cron_enabled: z.boolean().optional(),
      cron_days: z.number().int().min(1).max(365).optional(),
      cron_include_employees: z.boolean().optional(),
      cron_include_documents: z.boolean().optional(),
      email_from_name: z.string().trim().max(100).optional(),
    }).strict(),
  }, async ({ settings }) => {
    try {
      const p = livePrincipal(db, principal); assertScope(p,'settings.write'); assertRole(p,'owner');
      const mapped: Record<string, any> = {};
      if (settings.email_enabled !== undefined) mapped['email.enabled'] = settings.email_enabled;
      if (settings.whatsapp_enabled !== undefined) mapped['whatsapp.enabled'] = settings.whatsapp_enabled;
      if (settings.whatsapp_language !== undefined) mapped['whatsapp.language'] = settings.whatsapp_language;
      if (settings.email_language !== undefined) mapped['email.language'] = settings.email_language;
      if (settings.expiry_warning_days !== undefined) mapped['expiry_warning_days'] = settings.expiry_warning_days;
      if (settings.cron_enabled !== undefined) mapped['cron.enabled'] = settings.cron_enabled;
      if (settings.cron_days !== undefined) mapped['cron.days'] = settings.cron_days;
      if (settings.cron_include_employees !== undefined) mapped['cron.include_employees'] = settings.cron_include_employees;
      if (settings.cron_include_documents !== undefined) mapped['cron.include_documents'] = settings.cron_include_documents;
      if (settings.email_from_name !== undefined) mapped['email.from_name'] = settings.email_from_name;
      if (Object.keys(mapped).length === 0) return fail('No settings provided.', 'invalid_body');
      atomic(db, () => { setSettings(db, p.scope, mapped); });
      recordMcpAudit(db, { workspaceId: p.scope.workspaceId, accountId: p.user.id, issuer: p.identity.issuer, subject: p.identity.subject, clientId: p.identity.clientId, toolName: 'update_reminder_settings', outcome: 'ok', details: { keys: Object.keys(mapped) } });
      return ok({ settings: safeSettings(readAllSettings(db, p.scope) as Record<string,unknown>) });
    } catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('get_email_settings', 'Read safe email settings.', {}, async () => {
    try { const p = livePrincipal(db, principal); assertScope(p,'settings.read'); assertRole(p,'owner'); const s = readAllSettings(db,p.scope) as any; return ok({ email: { enabled: s['email.enabled'], recipients: s['email.recipients'], cc: s['email.cc'], from_name: s['email.from_name'], language: s['email.language'], notification_intervals: s['email.notification_intervals'] } }); }
    catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('update_email_settings', 'Update allowed email settings.', {
    enabled: z.boolean().optional(),
    language: z.enum(['ar','en']).optional(),
    from_name: z.string().trim().max(100).optional(),
    notification_intervals: z.array(z.string()).max(10).optional(),
  }, async (args) => {
    try {
      const p = livePrincipal(db, principal); assertScope(p,'settings.write'); assertRole(p,'owner');
      const mapped: Record<string, any> = {};
      if (args.enabled !== undefined) mapped['email.enabled'] = args.enabled;
      if (args.language !== undefined) mapped['email.language'] = args.language;
      if (args.from_name !== undefined) mapped['email.from_name'] = args.from_name;
      if (args.notification_intervals !== undefined) mapped['email.notification_intervals'] = [...new Set(args.notification_intervals.map(String))];
      atomic(db, () => { setSettings(db, p.scope, mapped); });
      return ok({ ok: true });
    } catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('add_email_recipient', 'Add an email recipient to reminder recipients.', {
    email: z.string().trim().email(),
  }, async ({ email }) => {
    try {
      const p = livePrincipal(db, principal); assertScope(p,'settings.write'); assertRole(p,'owner');
      const value = email.trim().toLowerCase();
      atomic(db, () => {
        const list = getStringList(db, p.scope, 'email.recipients');
        if (!list.map(v => v.toLowerCase()).includes(value)) list.push(value);
        setSettings(db, p.scope, { 'email.recipients': list });
      });
      recordMcpAudit(db, { workspaceId: p.scope.workspaceId, accountId: p.user.id, issuer: p.identity.issuer, subject: p.identity.subject, clientId: p.identity.clientId, toolName: 'add_email_recipient', outcome: 'ok', details: { email: value } });
      return ok({ recipients: getStringList(db, p.scope, 'email.recipients') });
    } catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('list_whatsapp_recipients', 'List WhatsApp management recipients.', {}, async () => {
    try {
      const p = livePrincipal(db, principal); assertScope(p,'whatsapp.read'); assertRole(p,'owner');
      const rows = listRows(db, p.scope, 'whatsapp_recipients', { limit: 200, offset: 0, order: { field: 'created_at', direction: 'desc' } });
      return ok({ items: rows });
    } catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('add_whatsapp_recipient', 'Add a WhatsApp management recipient (disabled by default).', {
    label: z.string().trim().min(1).max(120),
    phone: z.string().trim().min(6).max(40),
  }, async ({ label, phone }) => {
    try {
      const p = livePrincipal(db, principal); assertScope(p,'whatsapp.write'); assertRole(p,'owner');
      const normalized = normalizeWhatsAppPhone(phone);
      if (!normalized) return fail('Invalid phone number.', 'invalid_phone');
      const row = insertRow(db, p.scope, 'whatsapp_recipients', { label, phone: normalized, enabled: 0 });
      recordMcpAudit(db, { workspaceId: p.scope.workspaceId, accountId: p.user.id, issuer: p.identity.issuer, subject: p.identity.subject, clientId: p.identity.clientId, toolName: 'add_whatsapp_recipient', outcome: 'ok', details: { id: row.id } });
      return ok({ item: row });
    } catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('update_whatsapp_recipient', 'Update a WhatsApp management recipient.', {
    id: z.string().trim().min(1),
    label: z.string().trim().min(1).max(120).optional(),
    phone: z.string().trim().min(6).max(40).optional(),
    enabled: z.boolean().optional(),
  }, async ({ id, ...patch }) => {
    try {
      const p = livePrincipal(db, principal); assertScope(p,'whatsapp.write'); assertRole(p,'owner');
      const next: Row = { ...patch };
      if (typeof patch.phone === 'string') {
        const normalized = normalizeWhatsAppPhone(patch.phone);
        if (!normalized) return fail('Invalid phone number.', 'invalid_phone');
        next.phone = normalized;
      }
      if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled ? 1 : 0;
      const row = updateRow(db, p.scope, 'whatsapp_recipients', id, next);
      if (!row) return fail('Recipient not found.', 'not_found');
      recordMcpAudit(db, { workspaceId: p.scope.workspaceId, accountId: p.user.id, issuer: p.identity.issuer, subject: p.identity.subject, clientId: p.identity.clientId, toolName: 'update_whatsapp_recipient', outcome: 'ok', details: { id } });
      return ok({ item: row });
    } catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('prepare_whatsapp_message', 'Prepare a WhatsApp message and return a browser confirmation link. No message is sent.', {
    recipient_id: z.string().trim().min(1),
    text: z.string().trim().min(1).max(2000),
  }, async ({ recipient_id, text }) => {
    try {
      const p = livePrincipal(db, principal); assertScope(p,'whatsapp.send.confirmation'); assertRole(p,'owner');
      const confirmation = createWhatsAppConfirmation(db, config, p, recipient_id, text);
      recordMcpAudit(db, { workspaceId: p.scope.workspaceId, accountId: p.user.id, issuer: p.identity.issuer, subject: p.identity.subject, clientId: p.identity.clientId, toolName: 'prepare_whatsapp_message', outcome: 'ok', details: { confirmation_id: confirmation.confirmationId } });
      return ok(confirmation);
    } catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  server.tool('get_whatsapp_confirmation_status', 'Get status of a WhatsApp confirmation.', {
    confirmation_id: z.string().trim().min(1),
  }, async ({ confirmation_id }) => {
    try {
      const p = livePrincipal(db, principal); assertScope(p,'whatsapp.read'); assertRole(p,'owner');
      const status = getWhatsAppConfirmationStatus(db, p, confirmation_id);
      return ok(status);
    } catch (e: any) { return fail(e?.message ?? 'Failed', e?.code); }
  });

  return server;
}
