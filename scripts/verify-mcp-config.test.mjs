import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { loadConfig, validateConfig } from '../server/config.ts';

const base = { JWT_SECRET: randomBytes(32).toString('hex'), NODE_ENV: 'test' };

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

test('MCP enabled config validates', () => {
  const config = loadConfig({
    ...base,
    ROMANI_MCP_ENABLED: 'true',
    ROMANI_MCP_ISSUER: 'https://issuer.example',
    ROMANI_MCP_RESOURCE: 'https://app.example/api/mcp',
    ROMANI_MCP_ALLOWED_CLIENT_IDS: 'chatgpt,claude',
    ROMANI_PUBLIC_BASE_URL: 'https://app.example',
    ROMANI_MCP_ACTION_SECRET: randomBytes(32).toString('hex'),
  });
  assert.doesNotThrow(() => validateConfig(config));
  assert.deepEqual(config.mcpAllowedClientIds, ['chatgpt', 'claude']);
});
