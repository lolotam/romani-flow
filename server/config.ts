import path from 'node:path';
import { readPairingConfig, type PairingConfig } from './whatsapp/config.js';
import { readExtractionConfig, type ExtractionConfig } from './extraction/config.js';
import { readClientRedirectUris } from './mcp/clients.js';
import { configuredAsProfile, findHostedProfile } from './mcp/profiles.js';

/**
 * Central configuration for the API server.
 *
 * Every environment variable is read here exactly once and validated here exactly
 * once, so the rest of the server never touches `process.env` directly.
 */

export type NodeEnv = 'development' | 'production' | 'test';
export type AuthProvider = 'legacy' | 'clerk';

/**
 * Who owns the OAuth authorization server of the MCP connector.
 *
 * - `local`: Romani itself is the authorization server. It owns the
 *   authorization endpoint, the token endpoint, the JWKS and the dynamic client
 *   registration. The issuer is the deployment's own address.
 * - `external`: an external authorization server mints the tokens. Romani only
 *   verifies them against the configured JWKS and never issues one.
 *
 * The mode is never inferred: an operator states it, so a deployment can never
 * silently start minting tokens for an issuer it does not own.
 */
export type McpAuthMode = 'local' | 'external';

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  /** Password comes from the environment only — it is never stored in the database. */
  pass: string | null;
  from: string;
}

export interface AppConfig {
  env: NodeEnv;
  port: number;
  dataDir: string;
  uploadsDir: string;
  dbPath: string;
  jwtSecret: string | null;
  jwtTtlSeconds: number;
  cookieName: string;
  authProvider: AuthProvider;
  platformAdminEmails: string[];
  /**
   * The address that may claim the legacy workspace after the Clerk switch.
   * Required in Clerk mode until the legacy workspace is claimed: while it is
   * unset, a new organization gets 503 legacy_claim_pending instead of a new
   * workspace, so the legacy data can never be taken by the wrong owner.
   */
  legacyClaimEmail: string | null;
  smtp: SmtpConfig;
  whatsapp: PairingConfig;
  /** The key that seals the SMTP password of a member relay. Never leaves the server. */
  appEncryptionKey: string | null;
  /** The relay hosts the server may reach even when they resolve to a private address. */
  smtpAllowedHosts: string[];
  /** The relay hosts that may use a plaintext session outside production. */
  smtpAllowPlaintextHosts: string[];
  maxUploadBytes: number;
  maxEmailAttachmentBytes: number;
  /** The size of the encoded MIME message, which is larger than the raw files. */
  maxEmailMessageBytes: number;
  allowedFileTypes: string[];
  adminSeedEmails: string[];
  /** From ADMIN_SEED_PASSWORD only. There is deliberately no default value. */
  adminSeedPassword: string | null;
  cronEnabled: boolean;
  cronSchedule: string;
  /** Backend-only AI extraction settings. Disabled and unconfigured by default. */
  extraction: ExtractionConfig;
  /** Whether the remote MCP connector is enabled. Disabled means no MCP surface. */
  mcpEnabled: boolean;
  /** OAuth issuer expected to have minted MCP access tokens. */
  mcpIssuer: string;
  /** OAuth protected-resource / audience value for this Romani MCP endpoint. */
  mcpResource: string;
  /** Allowed OAuth client ids, comma-separated in env. Empty disables MCP. */
  mcpAllowedClientIds: string[];
  mcpClientRedirectUris: ReadonlyMap<string, readonly string[]>;
  /**
   * The hosted profiles that may enroll themselves without a client id.
   *
   * The list is empty by default, so a legacy configuration can never open
   * the registration without an id by accident. Only a profile Romani ships
   * and that the deployment configured with its own callback may be listed.
   */
  mcpDcrClientIds: string[];
  /** Public base URL of this Romani deployment, used for metadata and upload handoff links. */
  publicBaseUrl: string;
  /** Secret used to sign MCP browser-handoff and confirmation state. Falls back to JWT secret. */
  mcpActionSecret: string;
  /** Who owns the authorization server. Null while MCP is not configured. */
  mcpAuthMode: McpAuthMode | null;
  /** The raw `ROMANI_MCP_AUTH_MODE` text, kept so an invalid value can be named. */
  mcpAuthModeRaw: string;
  /** The JWKS of the external issuer. Required in `external` mode only. */
  mcpJwksUri: string;
}

const MIN_ADMIN_PASSWORD_LENGTH = 12;

/** The same shape the routes accept for an address. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const DEFAULT_ALLOWED_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  'text/csv',
];

function readString(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const raw = env[key];
  return raw === undefined || raw.trim() === '' ? fallback : raw.trim();
}

function readOptionalString(env: NodeJS.ProcessEnv, key: string): string | null {
  const raw = env[key];
  return raw === undefined || raw.trim() === '' ? null : raw.trim();
}

function readInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readBool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function readList(env: NodeJS.ProcessEnv, key: string, fallback: string[]): string[] {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : fallback;
}

function readEnv(env: NodeJS.ProcessEnv): NodeEnv {
  const raw = readString(env, 'NODE_ENV', 'development');
  if (raw === 'production' || raw === 'test') return raw;
  return 'development';
}

/**
 * Reads the first env var that is present from a list of accepted names.
 *
 * The SMTP variables are already configured in the production environment under
 * names that cannot be verified from here, so every common alias is accepted.
 * The canonical `SMTP_*` name is always tried first.
 */
function readFirst(env: NodeJS.ProcessEnv, keys: string[], fallback: string): string {
  for (const key of keys) {
    const raw = env[key];
    if (raw !== undefined && raw.trim() !== '') return raw.trim();
  }
  return fallback;
}

function readFirstOptional(env: NodeJS.ProcessEnv, keys: string[]): string | null {
  for (const key of keys) {
    const raw = env[key];
    if (raw !== undefined && raw.trim() !== '') return raw.trim();
  }
  return null;
}

function readFirstInt(env: NodeJS.ProcessEnv, keys: string[], fallback: number): number {
  for (const key of keys) {
    const raw = env[key];
    if (raw === undefined || raw.trim() === '') continue;
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function readFirstBool(env: NodeJS.ProcessEnv, keys: string[], fallback: boolean): boolean {
  for (const key of keys) {
    const raw = env[key];
    if (raw === undefined || raw.trim() === '') continue;
    return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
  }
  return fallback;
}

const SMTP_HOST_KEYS = ['SMTP_HOST', 'MAIL_HOST', 'EMAIL_HOST'];
const SMTP_PORT_KEYS = ['SMTP_PORT', 'MAIL_PORT', 'EMAIL_PORT'];
const SMTP_SECURE_KEYS = ['SMTP_SECURE', 'MAIL_SECURE', 'EMAIL_SECURE'];
const SMTP_USER_KEYS = ['SMTP_USER', 'SMTP_USERNAME', 'MAIL_USER', 'EMAIL_USER', 'EMAIL_USERNAME'];
const SMTP_PASS_KEYS = [
  'SMTP_PASS',
  'SMTP_PASSWORD',
  'MAIL_PASS',
  'MAIL_PASSWORD',
  'EMAIL_PASS',
  'EMAIL_PASSWORD',
];
const SMTP_FROM_KEYS = ['SMTP_FROM', 'MAIL_FROM', 'EMAIL_FROM', 'FROM_EMAIL', 'SMTP_FROM_ADDRESS'];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = readEnv(env);
  const dataDir = path.resolve(readString(env, 'DATA_DIR', path.join(process.cwd(), 'data')));
  const uploadsDir = path.resolve(readString(env, 'UPLOADS_DIR', path.join(dataDir, 'uploads')));
  const dbPath = path.resolve(readString(env, 'DB_PATH', path.join(dataDir, 'romani.db')));

  // No default sender. An entirely absent SMTP configuration disables mail.
  const smtpUser = readFirst(env, SMTP_USER_KEYS, '');
  const smtpFrom = readFirst(env, SMTP_FROM_KEYS, '');
  const smtpPass = readFirstOptional(env, SMTP_PASS_KEYS);

  return {
    env: nodeEnv,
    port: readInt(env, 'PORT', 3000),
    dataDir,
    uploadsDir,
    dbPath,
    jwtSecret: readOptionalString(env, 'JWT_SECRET'),
    jwtTtlSeconds: readInt(env, 'JWT_TTL_SECONDS', 12 * 60 * 60),
    cookieName: readString(env, 'SESSION_COOKIE_NAME', 'romani_session'),
    authProvider: readString(env, 'AUTH_PROVIDER', 'legacy') as AuthProvider,
    platformAdminEmails: readList(env, 'PLATFORM_ADMIN_EMAILS', []).map(email => email.toLowerCase()),
    legacyClaimEmail: readOptionalString(env, 'LEGACY_CLAIM_EMAIL')?.toLowerCase() ?? null,
    whatsapp: readPairingConfig(env),
  appEncryptionKey: readOptionalString(env, 'APP_ENCRYPTION_KEY'),
  smtpAllowedHosts: readList(env, 'SMTP_ALLOWED_HOSTS', []).map(host => host.trim().toLowerCase()).filter(Boolean),
  smtpAllowPlaintextHosts: readList(env, 'SMTP_ALLOW_PLAINTEXT_HOSTS', []).map(host => host.trim().toLowerCase()).filter(Boolean),
    smtp: {
      host: readFirst(env, SMTP_HOST_KEYS, smtpUser || smtpPass || smtpFrom ? 'smtp.gmail.com' : ''),
      port: readFirstInt(env, SMTP_PORT_KEYS, 587),
      secure: readFirstBool(env, SMTP_SECURE_KEYS, false),
      user: smtpUser,
      pass: smtpPass,
      from: smtpFrom,
    },
    maxUploadBytes: readInt(env, 'MAX_UPLOAD_MB', 25) * 1024 * 1024,
    maxEmailAttachmentBytes: readInt(env, 'MAX_EMAIL_ATTACHMENT_MB', 20) * 1024 * 1024,
    // Gmail rejects a message above 25 MB, and base64 encoding adds roughly a
    // third to the raw attachment size.
    maxEmailMessageBytes: readInt(env, 'MAX_EMAIL_MESSAGE_MB', 24) * 1024 * 1024,
    allowedFileTypes: readList(env, 'ALLOWED_FILE_TYPES', DEFAULT_ALLOWED_TYPES),
    adminSeedEmails: readList(env, 'ADMIN_SEED_EMAILS', []),
    adminSeedPassword: readOptionalString(env, 'ADMIN_SEED_PASSWORD'),
    cronEnabled: readBool(env, 'CRON_ENABLED', true),
    cronSchedule: readString(env, 'CRON_SCHEDULE', '0 8 * * *'),
    extraction: readExtractionConfig(env),
    mcpEnabled: readBool(env, 'ROMANI_MCP_ENABLED', false),
    mcpIssuer: readString(env, 'ROMANI_MCP_ISSUER', ''),
    mcpResource: readString(env, 'ROMANI_MCP_RESOURCE', ''),
    mcpAllowedClientIds: readList(env, 'ROMANI_MCP_ALLOWED_CLIENT_IDS', []),
    mcpClientRedirectUris: readClientRedirectUris(readString(env, 'ROMANI_MCP_CLIENT_REDIRECT_URIS', '')),
    mcpDcrClientIds: readList(env, 'ROMANI_MCP_DCR_CLIENT_IDS', []),
    publicBaseUrl: readString(env, 'ROMANI_PUBLIC_BASE_URL', ''),
    mcpActionSecret: readString(env, 'ROMANI_MCP_ACTION_SECRET', readString(env, 'JWT_SECRET', '')),
    mcpAuthMode: readMcpAuthMode(env),
    mcpAuthModeRaw: readString(env, 'ROMANI_MCP_AUTH_MODE', ''),
    mcpJwksUri: readString(env, 'ROMANI_MCP_JWKS_URI', ''),
  };
}

/** Reads the declared authorization-server owner. Nothing is ever inferred. */
function readMcpAuthMode(env: NodeJS.ProcessEnv): McpAuthMode | null {
  const raw = readString(env, 'ROMANI_MCP_AUTH_MODE', '').toLowerCase();
  if (raw === 'local' || raw === 'external') return raw;
  return null;
}

/**
 * Fail fast on configuration that would be unsafe in production.
 * Called once during boot, before the HTTP server starts listening.
 */
export function validateConfig(config: AppConfig): void {
  const problems: string[] = [];
  if (config.smtp.host || config.smtp.user || config.smtp.pass || config.smtp.from) {
    for (const [key, value] of Object.entries({
      SMTP_USER: config.smtp.user,
      SMTP_PASS: config.smtp.pass,
      SMTP_FROM: config.smtp.from,
    })) {
      if (!value) problems.push(`${key} is required when SMTP is configured (no default).`);
    }
  }

  if (config.authProvider !== 'legacy') {
    // If clerk or anything else was configured, we gracefully run legacy native auth
    config.authProvider = 'legacy';
  }

  if (config.authProvider === 'legacy') {
    if (config.env === 'production' && !config.jwtSecret) {
      problems.push('JWT_SECRET is required in production (set it in the Dokploy environment).');
    }
    if (!config.jwtSecret && config.env !== 'production') {
      problems.push('JWT_SECRET is not set — sessions cannot be signed. Set it even in development.');
    }
    if (config.jwtSecret && config.jwtSecret.length < 32) {
      problems.push('JWT_SECRET must be at least 32 characters long.');
    }
  }
  if (!config.adminSeedEmails.every((email) => email.includes('@'))) {
    problems.push('ADMIN_SEED_EMAILS must be a comma-separated list of valid email addresses.');
  }
  if (config.legacyClaimEmail && !EMAIL_PATTERN.test(config.legacyClaimEmail)) {
    problems.push('LEGACY_CLAIM_EMAIL must be a valid email address.');
  }
  if (config.adminSeedEmails.length > 0 && !config.adminSeedPassword) {
    problems.push('ADMIN_SEED_PASSWORD is required when ADMIN_SEED_EMAILS is set (there is no default password).');
  }
  if (config.adminSeedPassword && config.adminSeedPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
    problems.push(`ADMIN_SEED_PASSWORD must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters long.`);
  }

  const mcpConfigured =
    config.mcpEnabled ||
    Boolean(config.mcpIssuer) ||
    Boolean(config.mcpResource) ||
    config.mcpAllowedClientIds.length > 0 ||
    config.mcpDcrClientIds.length > 0 ||
    Boolean(config.mcpAuthModeRaw);
  if (config.mcpEnabled) {
    if (!config.mcpIssuer) problems.push('ROMANI_MCP_ISSUER is required when MCP is enabled.');
    if (!config.mcpResource) problems.push('ROMANI_MCP_RESOURCE is required when MCP is enabled.');
    if (config.mcpAllowedClientIds.length === 0) {
      problems.push('ROMANI_MCP_ALLOWED_CLIENT_IDS is required when MCP is enabled.');
    }
    if (!config.publicBaseUrl) problems.push('ROMANI_PUBLIC_BASE_URL is required when MCP is enabled.');
    if (!config.mcpAuthMode) {
      problems.push(
        'ROMANI_MCP_AUTH_MODE is required when MCP is enabled and must be "local" or "external".',
      );
    } else if (config.mcpAuthModeRaw && config.mcpAuthModeRaw.toLowerCase() !== config.mcpAuthMode) {
      problems.push('ROMANI_MCP_AUTH_MODE must be "local" or "external".');
    }
    for (const [name, value] of [
      ['ROMANI_MCP_ISSUER', config.mcpIssuer],
      ['ROMANI_MCP_RESOURCE', config.mcpResource],
      ['ROMANI_PUBLIC_BASE_URL', config.publicBaseUrl],
      ['ROMANI_MCP_JWKS_URI', config.mcpJwksUri],
    ] as const) {
      if (!value) continue;
      try {
        const url = new URL(value);
        const allowHttp = config.env !== 'production' && url.protocol === 'http:';
        if (url.protocol !== 'https:' && !allowHttp) {
          problems.push(`${name} must use https (http is allowed only outside production).`);
        }
      } catch {
        problems.push(`${name} must be a valid URL.`);
      }
    }
    if (config.mcpAuthMode === 'local') {
      if (
        config.mcpClientRedirectUris.size !== config.mcpAllowedClientIds.length ||
        !config.mcpAllowedClientIds.every((id) => config.mcpClientRedirectUris.has(id))
      ) {
        problems.push('ROMANI_MCP_CLIENT_REDIRECT_URIS must map every allowed client ID to exact redirect URIs in local mode.');
      }
      // The issuer identifies the authorization server. When Romani owns it, the
      // issuer is this deployment's own address and nothing else may claim it.
      const expectedIssuer = config.publicBaseUrl ? `${config.publicBaseUrl.replace(/\/$/, '')}/api/mcp/oauth` : '';
      const expectedResource = config.publicBaseUrl ? `${config.publicBaseUrl.replace(/\/$/, '')}/api/mcp` : '';
      if (expectedIssuer && config.mcpIssuer && config.mcpIssuer !== expectedIssuer) {
        problems.push(
          `ROMANI_MCP_ISSUER must be "${expectedIssuer}" when ROMANI_MCP_AUTH_MODE is "local".`,
        );
      }
      if (expectedResource && config.mcpResource && config.mcpResource !== expectedResource) {
        problems.push(
          `ROMANI_MCP_RESOURCE must be "${expectedResource}" when ROMANI_MCP_AUTH_MODE is "local".`,
        );
      }
      if (config.mcpJwksUri) {
        problems.push('ROMANI_MCP_JWKS_URI must not be set when ROMANI_MCP_AUTH_MODE is "local".');
      }
    }
    if (config.mcpAuthMode === 'external') {
      problems.push('ROMANI_MCP_AUTH_MODE external is unavailable until authenticated account linking is supported.');
      if (!config.mcpJwksUri) {
        problems.push('ROMANI_MCP_JWKS_URI is required when ROMANI_MCP_AUTH_MODE is "external".');
      }
    }
    // A registration without a client id is opened per profile, and only for
    // a profile Romani ships with its own callback. Anything else would let a
    // client pick its own identity.
    for (const clientId of config.mcpDcrClientIds) {
      const profile = findHostedProfile(clientId);
      if (!profile) {
        problems.push(
          `ROMANI_MCP_DCR_CLIENT_IDS may only name a hosted profile Romani supports (${clientId} is unknown).`,
        );
        continue;
      }
      if (!config.mcpAllowedClientIds.includes(clientId)) {
        problems.push(
          `ROMANI_MCP_DCR_CLIENT_IDS names ${clientId}, which is not in ROMANI_MCP_ALLOWED_CLIENT_IDS.`,
        );
        continue;
      }
      const configured = config.mcpClientRedirectUris.get(clientId) ?? [];
      if (!configuredAsProfile(clientId, configured)) {
        problems.push(
          `ROMANI_MCP_CLIENT_REDIRECT_URIS must map ${clientId} to exactly its hosted callback ${profile.redirectUris.join(', ')}.`,
        );
      }
    }
    if (config.mcpActionSecret.length < 32) {
      problems.push('ROMANI_MCP_ACTION_SECRET (or JWT_SECRET) must be at least 32 characters when MCP is enabled.');
    }
  } else if (mcpConfigured) {
    // Partial MCP config is fail-closed: no endpoint exposure until explicitly enabled.
    config.mcpEnabled = false;
  }

  if (problems.length > 0) {
    throw new Error(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
  }
}

export function isSmtpConfigured(config: AppConfig): boolean {
  return Boolean(config.smtp.host && config.smtp.user && config.smtp.pass && config.smtp.from);
}
