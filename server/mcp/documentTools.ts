import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { listRows, insertRow, type Row } from '../repositories/base.js';
import { documentStatus, normalizeDate } from '../utils/dates.js';
import { getNumber } from '../repositories/settings.js';
import { documentNumber as documentNumberContract } from '../contracts/documentNumber.js';
import {
  claimUploadHandoff,
  completeUploadHandoff,
  createUploadHandoff,
  releaseUploadHandoff,
} from './uploadHandoff.js';
import { audit, authorize, currentPrincipal, defineTool, ok, run } from './tools.js';
import type { McpDeps, McpPrincipal } from './types.js';

/**
 * The document tools of the connector.
 *
 * A document is created from a file that the operator uploaded in the browser.
 * The assistant prepares the upload, the operator performs it, and only then
 * can the document be created. The reference of that file is claimed exactly
 * once, so two creations that race cannot use the same file twice.
 */

/** The fields a document may carry, and the catalog they are taken from. */
const DOCUMENT_FIELDS = [
  'beneficiary_type',
  'company_id',
  'employee_id',
  'entity_name',
  'document_type_id',
  'ministry_id',
  'title',
  'document_number',
  'issue_date',
  'expiry_date',
  'notes',
];

export function registerDocumentTools(
  server: McpServer,
  principal: McpPrincipal,
  deps: McpDeps,
): void {
  const { db, config, documents } = deps;

  defineTool(server, 
    'list_documents',
    'List the documents of the workspace.',
    z.object({
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).max(100000).optional(),
    }).strict(),
    async ({ limit, offset }) =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'documents.read', 'viewer');
        const rows = listRows(db, p.scope, 'documents', {
          limit: limit ?? 50,
          offset: offset ?? 0,
          order: { field: 'created_at', direction: 'desc' },
        });
        audit(deps, p, 'list_documents', 'ok', { count: rows.length });
        return ok({ items: rows });
      }),
  );

  defineTool(server, 
    'get_document_fields',
    'Return the fields of a document and the catalog they are taken from.',
    z.object({}).strict(),
    async () =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'documents.read', 'viewer');
        const [companies, employees, documentTypes, ministries] = ['companies', 'employees', 'document_types', 'ministries'].map(
          (table) => listRows(db, p.scope, table, { limit: 500, offset: 0 }),
        );
        return ok({
          fields: DOCUMENT_FIELDS,
          beneficiary_types: ['company', 'employee'],
          companies,
          employees,
          document_types: documentTypes,
          ministries,
        });
      }),
  );

  defineTool(server, 
    'create_category',
    'Create a category of documents.',
    z.object({
      name: z.string().trim().min(1).max(120),
      name_ar: z.string().trim().min(1).max(120),
    }).strict(),
    async ({ name, name_ar }) =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'documents.write', 'editor');
        const row = insertRow(db, p.scope, 'document_types', { name, name_ar });
        audit(deps, p, 'create_category', 'ok', { id: row.id });
        return ok({ item: row });
      }),
  );

  defineTool(server, 
    'prepare_document_upload',
    'Prepare the upload of one file and return the link of the browser upload.',
    z.object({
      file_name: z.string().trim().min(1).max(255),
      mime_type: z.string().trim().min(1).max(255),
      size_bytes: z.number().int().min(1).max(config.maxUploadBytes),
    }).strict(),
    async (args) =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'documents.write', 'editor');
        if (!config.allowedFileTypes.includes(args.mime_type)) {
          throw Object.assign(new Error('This file type is not allowed.'), {
            code: 'invalid_file_type',
            status: 400,
          });
        }
        const handoff = createUploadHandoff(db, config, p, args);
        audit(deps, p, 'prepare_document_upload', 'ok', { handoff_id: handoff.handoffId });
        return ok(handoff);
      }),
  );

  defineTool(server, 
    'create_document',
    'Create a document from the file of a prepared upload.',
    z.object({
      upload_handoff_id: z.string().trim().min(1),
      beneficiary_type: z.enum(['company', 'employee']),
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
    }).strict(),
    async (args) =>
      run(async () => {
        const p = currentPrincipal(db, principal);
        authorize(p, 'documents.write', 'editor');

        // The beneficiary decides which reference the document carries.
        if (args.beneficiary_type === 'company' && !args.company_id) {
          throw Object.assign(new Error('A document of a company needs the company.'), {
            code: 'invalid_body',
            status: 400,
          });
        }
        if (args.beneficiary_type === 'employee' && !args.employee_id) {
          throw Object.assign(new Error('A document of an employee needs the employee.'), {
            code: 'invalid_body',
            status: 400,
          });
        }

        // The document number is validated by the same contract as the route of
        // the application.
        let documentNumber: string | null = null;
        if (args.document_number) {
          const parsed = documentNumberContract.safeParse(args.document_number);
          if (!parsed.success) {
            throw Object.assign(new Error('Invalid document number.'), {
              code: 'invalid_document_number',
              status: 400,
            });
          }
          documentNumber = parsed.data;
        }

        // The reference of the file is claimed before the document is written.
        // The claim is scoped to this workspace and this account, and only one
        // caller can hold it.
        const handoff = claimUploadHandoff(db, p, args.upload_handoff_id);

        const payload: Row = {
          company_id: args.beneficiary_type === 'company' ? args.company_id : null,
          employee_id: args.beneficiary_type === 'employee' ? args.employee_id : null,
          document_type_id: args.document_type_id,
          ministry_id: args.ministry_id,
          title: args.title,
          document_number: documentNumber,
          issue_date: args.issue_date ?? null,
          expiry_date: args.expiry_date ?? null,
          notes: args.notes ?? null,
          upload_id: handoff.upload_id,
        };
        if (args.entity_name) payload.entity_name = args.entity_name;

        const warningDays = getNumber(db, p.scope, 'expiry_warning_days', 30);
        const statusFor = (expiry: string | null) => documentStatus(expiry, warningDays);
        if (payload.expiry_date) payload.expiry_date = normalizeDate(payload.expiry_date);

        try {
          const created = await documents.createDocument(p.scope, payload, statusFor, {
            uploadOwner: { userId: p.user.id, scope: `mcp:${args.upload_handoff_id}` },
          });
          completeUploadHandoff(db, p, args.upload_handoff_id);
          audit(deps, p, 'create_document', 'created', {
            document_id: created?.id ?? null,
            upload_handoff_id: args.upload_handoff_id,
          });
          return ok({ item: created });
        } catch (error) {
          // The document was not written, so the reference goes back to the
          // state it was in and a corrected attempt can use it again.
          releaseUploadHandoff(db, p, args.upload_handoff_id);
          throw error;
        }
      }),
  );
}
