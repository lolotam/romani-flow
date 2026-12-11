-- MCP connector identity links and human-confirmed WhatsApp action state.
-- The connector is disabled by default; these tables exist so enabled deployments
-- can bind external identities and record durable confirmation decisions.

CREATE TABLE IF NOT EXISTS mcp_identity_links (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  client_id TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revoked_at TEXT,
  last_seen_at TEXT,
  UNIQUE (issuer, subject, client_id)
);

CREATE INDEX IF NOT EXISTS idx_mcp_identity_links_workspace
  ON mcp_identity_links(workspace_id, account_id, revoked_at);

CREATE TABLE IF NOT EXISTS mcp_whatsapp_confirmations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  client_id TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  recipient_phone TEXT NOT NULL,
  recipient_label TEXT NOT NULL,
  message_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','dispatching','accepted','rejected','unknown','expired','cancelled')),
  failure_code TEXT,
  provider_message_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  dispatched_at TEXT,
  attempted_at TEXT,
  completed_at TEXT,
  confirmation_token_hash TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_mcp_whatsapp_confirmations_lookup
  ON mcp_whatsapp_confirmations(workspace_id, account_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_mcp_whatsapp_confirmations_pending_expiry
  ON mcp_whatsapp_confirmations(expires_at) WHERE status = 'pending';

-- Registered OAuth clients of Romani's own authorization server.
-- The registered redirect URIs are the only ones the authorization endpoint
-- accepts, and they are matched exactly.
CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT,
  redirect_uris_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS mcp_audit_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT REFERENCES admin_users(id) ON DELETE SET NULL,
  issuer TEXT,
  subject TEXT,
  client_id TEXT,
  tool_name TEXT NOT NULL,
  outcome TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_audit_events_workspace
  ON mcp_audit_events(workspace_id, created_at);
CREATE TABLE IF NOT EXISTS mcp_upload_handoffs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  client_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','uploaded','claimed','consumed','expired','cancelled')),
  upload_id TEXT REFERENCES pending_uploads(id) ON DELETE SET NULL,
  file_name TEXT,
  mime_type TEXT,
  size_bytes INTEGER,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  used_at TEXT,
  token_hash TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_mcp_upload_handoffs_lookup
  ON mcp_upload_handoffs(workspace_id, account_id, status, created_at);
CREATE TABLE IF NOT EXISTS mcp_link_states (
  state TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  code_challenge TEXT NOT NULL,
  nonce TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  issuer TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_link_states_expires ON mcp_link_states(expires_at);
CREATE TABLE IF NOT EXISTS mcp_auth_codes (
  code_hash TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  subject TEXT NOT NULL,
  issuer TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_mcp_auth_codes_expires ON mcp_auth_codes(expires_at);
