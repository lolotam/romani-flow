import cron from 'node-cron';
import type { SettingValue } from '../repositories/settings.js';
import { NOTIFICATION_INTERVALS } from './intervals.js';

/**
 * The validation of the operational settings.
 *
 * The rules live here and not in a route, because the settings are written from
 * more than one place: the administrator writes them in the app, and an
 * assistant writes them through the MCP connector. Both paths have to accept
 * exactly the same values and refuse exactly the same ones, so both use these
 * rules.
 */

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export interface SettingRule {
  validate: (value: unknown) => SettingValue | null;
  message: string;
}

function boolRule(): SettingRule {
  return {
    validate: (value) => (typeof value === 'boolean' ? value : null),
    message: 'must be true or false',
  };
}

function numberRule(min: number, max: number): SettingRule {
  return {
    validate: (value) => {
      const parsed = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(parsed) || parsed < min || parsed > max) return null;
      return parsed;
    },
    message: `must be a number between ${min} and ${max}`,
  };
}

function stringRule(maxLength: number): SettingRule {
  return {
    validate: (value) =>
      typeof value === 'string' && value.length <= maxLength ? value : null,
    message: `must be a string of at most ${maxLength} characters`,
  };
}

function emailListRule(): SettingRule {
  return {
    validate: (value) => {
      if (!Array.isArray(value)) return null;
      const items = value.map((entry) => String(entry).trim()).filter(Boolean);
      if (!items.every((entry) => EMAIL_PATTERN.test(entry))) return null;
      return items;
    },
    message: 'must be a list of valid email addresses',
  };
}

function intervalRule(): SettingRule {
  return {
    validate: (value) => {
      if (!Array.isArray(value)) return null;
      const items = value.map((entry) => Number.parseInt(String(entry), 10));
      if (!items.every((item) => (NOTIFICATION_INTERVALS as readonly number[]).includes(item))) {
        return null;
      }
      return [...new Set(items)].map(String);
    },
    message: `must be a combination of ${NOTIFICATION_INTERVALS.join(', ')}`,
  };
}

function languageRule(): SettingRule {
  return {
    validate: (value) => (value === 'ar' || value === 'en' ? value : null),
    message: "must be 'ar' or 'en'",
  };
}

/** The provider of an extraction is one of the two supported ones, or none. */
function providerRule(): SettingRule {
  return {
    validate: (value) => (value === '' || value === 'groq' || value === 'openrouter' ? value : null),
    message: "must be '', 'groq' or 'openrouter'",
  };
}

/** The model of an extraction is an empty value or one model identifier. */
function modelRule(): SettingRule {
  return {
    validate: (value) =>
      typeof value === 'string' &&
      value.length <= 128 &&
      (value === '' || /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.:-]+$/.test(value))
        ? value
        : null,
    message: 'must be empty or a model identifier of at most 128 characters',
  };
}

function cronRule(): SettingRule {
  return {
    validate: (value) => {
      if (typeof value !== 'string') return null;
      const expression = value.trim();
      if (!/^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/.test(expression)) return null;
      return cron.validate(expression) ? expression : null;
    },
    message: 'must be a valid five-field cron expression',
  };
}

/** Every setting an administrator may change, with the value it accepts. */
export const SETTING_RULES: Readonly<Record<string, SettingRule>> = Object.freeze({
  'whatsapp.enabled': boolRule(),
  'whatsapp.language': languageRule(),
  'email.enabled': boolRule(),
  'email.recipients': emailListRule(),
  'email.cc': emailListRule(),
  'email.from_name': stringRule(100),
  'email.language': languageRule(),
  'email.notification_intervals': intervalRule(),
  'expiry_warning_days': numberRule(1, 365),
  'cron.enabled': boolRule(),
  'cron.schedule': cronRule(),
  'cron.days': numberRule(1, 365),
  'cron.include_employees': boolRule(),
  'cron.include_documents': boolRule(),
  'ai_extraction.enabled': boolRule(),
  'ai_extraction.provider': providerRule(),
  'ai_extraction.model': modelRule(),
});

/**
 * The settings the MCP connector may write.
 *
 * The extraction selection is missing on purpose: it needs a live proof
 * against the provider, which the connector cannot produce. The schedule is
 * missing on purpose as well: it is a platform setting, and a workspace never
 * writes it.
 */
export const MCP_WRITABLE_SETTINGS: readonly string[] = Object.freeze([
  'whatsapp.enabled',
  'whatsapp.language',
  'email.enabled',
  'email.recipients',
  'email.cc',
  'email.from_name',
  'email.language',
  'email.notification_intervals',
  'expiry_warning_days',
  'cron.enabled',
  'cron.days',
  'cron.include_employees',
  'cron.include_documents',
]);

/** The settings the connector may read. */
export const MCP_READABLE_SETTINGS: readonly string[] = Object.freeze([
  ...MCP_WRITABLE_SETTINGS,
]);

export interface CollectedSettings {
  accepted: Record<string, SettingValue>;
  rejected: Array<{ key: string; reason: string }>;
}

export interface CollectOptions {
  /** Decides whether a key may be written at all. */
  allow?: (key: string) => boolean;
  /** Decides whether a writable key is refused for this caller. */
  restriction?: (key: string) => string | null;
  /** Drops a value that is already in effect, so nothing is written for it. */
  skip?: (key: string, value: SettingValue) => boolean;
}

/**
 * Validates a settings payload and splits it into the values that are accepted
 * and the ones that are refused.
 *
 * A refused value never reaches the database: the caller rejects the whole
 * request, because a partially written configuration is worse than a rejected
 * one.
 */
export function collectSettings(
  body: Record<string, unknown>,
  options: CollectOptions = {},
): CollectedSettings {
  const accepted: Record<string, SettingValue> = {};
  const rejected: Array<{ key: string; reason: string }> = [];

  for (const [key, rawValue] of Object.entries(body)) {
    const rule = SETTING_RULES[key];

    if (!rule) {
      rejected.push({
        key,
        reason: key.startsWith('cron.last_')
          ? 'This field is written by the scheduler and cannot be set.'
          : 'This setting is not editable.',
      });
      continue;
    }

    if (options.allow && !options.allow(key)) {
      rejected.push({ key, reason: 'This setting is not editable.' });
      continue;
    }

    const value = rule.validate(rawValue);
    if (value === null) {
      rejected.push({ key, reason: rule.message });
      continue;
    }

    if (options.skip?.(key, value)) continue;

    const unavailable = options.restriction?.(key) ?? null;
    if (unavailable) {
      rejected.push({ key, reason: unavailable });
      continue;
    }

    accepted[key] = value;
  }

  return { accepted, rejected };
}
