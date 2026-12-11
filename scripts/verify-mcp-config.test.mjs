import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { loadConfig, validateConfig } from '../server/config.ts';
import { getMcpRuntimeConfig, mcpAuthorizationServerMetadata, mcpResourceMetadata } from '../server/mcp/config.ts';

const base = { JWT_SECRET: randomBytes(32).toString('hex'), NODE_ENV: 'test' };

const local = {
  ...base,
  ROMANI_MCP_ENABLED: 'true',
  ROMANI_MCP_AUTH_MODE: 'local',
  ROMANI_MCP_ISSUER: 'https://app.example/api/mcp/oauth',
  ROMANI_MCP_RESOURCE: 'https://app.example/api/mcp',
  ROMANI_MCP_ALLOWED_CLIENT_IDS: 'chatgpt,claude',
  ROMANI_MCP_CLIENT_REDIRECT_URIS: '{"chatgpt":["https://example.test/chatgpt"],"claude":["https://example.test/claude"]}',
  ROMANI_PUBLIC_BASE_URL: 'https://app.example',
  ROMANI_MCP_ACTION_SECRET: randomBytes(32).toString('hex'),
};

test('MCP disabled when not configured', () => {
  const config = loadConfig(base);
  assert.equal(config.mcpEnabled, false);
  assert.doesNotThrow(() => validateConfig(config));
});

test('MCP partial config fails closed and stays disabled', () => {
  const config = loadConfig({ ...base, ROMANI_MCP_ISSUER: 'https://issuer.example' });
  assert.equal(config.mcpEnabled, false);
  assert.doesNotThrow(() => validateConfig(config));
});

test('MCP enabled requires explicit config', () => {
  const config = loadConfig({ ...base, ROMANI_MCP_ENABLED: 'true' });
  assert.throws(() => validateConfig(config), /ROMANI_MCP_ISSUER/);
});

test('the owner of the authorization server is never inferred', () => {
  const config = loadConfig({ ...local, ROMANI_MCP_AUTH_MODE: undefined });
  assert.equal(config.mcpAuthMode, null);
  assert.throws(() => validateConfig(config), /ROMANI_MCP_AUTH_MODE/);
});

test('an unknown authorization server owner is refused', () => {
  const config = loadConfig({ ...local, ROMANI_MCP_AUTH_MODE: 'guess' });
  assert.throws(() => validateConfig(config), /ROMANI_MCP_AUTH_MODE/);
});

test('MCP enabled config validates', () => {
  const config = loadConfig(local);
  assert.doesNotThrow(() => validateConfig(config));
  assert.deepEqual(config.mcpAllowedClientIds, ['chatgpt', 'claude']);
});

test('the local issuer is the address of this deployment', () => {
  const config = loadConfig({ ...local, ROMANI_MCP_ISSUER: 'https://other.example/issuer' });
  assert.throws(() => validateConfig(config), /ROMANI_MCP_ISSUER must be/);
});

test('the local resource is the endpoint of this deployment', () => {
  const config = loadConfig({ ...local, ROMANI_MCP_RESOURCE: 'https://other.example/mcp' });
  assert.throws(() => validateConfig(config), /ROMANI_MCP_RESOURCE must be/);
});

test('the local mode owns its keys and refuses a foreign one', () => {
  const config = loadConfig({ ...local, ROMANI_MCP_JWKS_URI: 'https://issuer.example/jwks' });
  assert.throws(() => validateConfig(config), /ROMANI_MCP_JWKS_URI must not be set/);
});

test('external mode cannot be enabled without an authenticated linking flow', () => {
  const config = loadConfig({
    ...local,
    ROMANI_MCP_AUTH_MODE: 'external',
    ROMANI_MCP_ISSUER: 'https://issuer.example',
    ROMANI_MCP_RESOURCE: 'https://app.example/api/mcp',
  });
  assert.throws(() => validateConfig(config), /ROMANI_MCP_JWKS_URI is required/);

  const withKeys = loadConfig({
    ...local,
    ROMANI_MCP_AUTH_MODE: 'external',
    ROMANI_MCP_ISSUER: 'https://issuer.example',
    ROMANI_MCP_RESOURCE: 'https://app.example/api/mcp',
    ROMANI_MCP_JWKS_URI: 'https://issuer.example/.well-known/jwks.json',
  });
  assert.throws(() => validateConfig(withKeys), /external is unavailable/);
  assert.equal(getMcpRuntimeConfig(withKeys).enabled, false);
});

test('the runtime config names the endpoints of the mode', () => {
  const localRuntime = getMcpRuntimeConfig(loadConfig(local));
  assert.equal(localRuntime.mode, 'local');
  assert.equal(localRuntime.authorizationEndpoint, 'https://app.example/api/mcp/oauth/authorize');
  assert.equal(localRuntime.tokenEndpoint, 'https://app.example/api/mcp/oauth/token');
  assert.equal(localRuntime.jwksUri, 'https://app.example/api/mcp/oauth/jwks');
  assert.equal(localRuntime.registrationEndpoint, 'https://app.example/api/mcp/oauth/register');
  assert.deepEqual(mcpResourceMetadata(localRuntime).authorization_servers, [
    'https://app.example/api/mcp/oauth',
  ]);
  assert.equal(
    mcpAuthorizationServerMetadata(localRuntime).authorization_endpoint,
    'https://app.example/api/mcp/oauth/authorize',
  );

  const externalRuntime = getMcpRuntimeConfig(
    loadConfig({
      ...local,
      ROMANI_MCP_AUTH_MODE: 'external',
      ROMANI_MCP_ISSUER: 'https://issuer.example',
      ROMANI_MCP_RESOURCE: 'https://app.example/api/mcp',
      ROMANI_MCP_JWKS_URI: 'https://issuer.example/.well-known/jwks.json',
    }),
  );
  assert.equal(externalRuntime.mode, 'external');
  assert.equal(externalRuntime.jwksUri, 'https://issuer.example/.well-known/jwks.json');
  // An external issuer publishes its own endpoints, so Romani names none.
  assert.equal(externalRuntime.authorizationEndpoint, '');
  assert.equal(externalRuntime.tokenEndpoint, '');
  assert.deepEqual(mcpResourceMetadata(externalRuntime).authorization_servers, [
    'https://issuer.example',
  ]);
});
