import { config } from 'dotenv';
import path from 'path';

const { parsed } = config();

const getEnvVar = (key: string): string => {
  const value = process.env[key] ?? parsed?.[key];
  if (!value) {
    throw new Error(`Env variable ${key} is required`);
  }
  return value;
};

/** Runtime mode */
export const NODE_ENV = process.env.NODE_ENV ?? parsed?.NODE_ENV ?? 'production';
/** Dev mode */
export const isDevEnv = NODE_ENV === 'development';
/** Prod mode */
export const isProdEnv = NODE_ENV === 'production';

/** bot's token */
export const BOT_TOKEN = isDevEnv
  ? getEnvVar('DEV_BOT_TOKEN')
  : getEnvVar('PROD_BOT_TOKEN');

/**
 * Base URL of a self-hosted Bot API server, e.g. http://telegram-bot-api:8081.
 * Empty means Telegram's hosted Bot API, which caps uploads at 50 MB.
 */
export const BOT_API_ROOT = (process.env.BOT_API_ROOT || parsed?.BOT_API_ROOT || '')
  .trim()
  .replace(/\/+$/, '');

/** Largest file, in MB, to send through a self-hosted Bot API server. */
export const MAX_FILE_MB = Number(process.env.MAX_FILE_MB || parsed?.MAX_FILE_MB) || 300;

/** Telegram id of bot admin */
export const BOT_ADMIN_ID = Number(getEnvVar('BOT_ADMIN_ID'));

// userbot
export const USERBOT_API_ID = Number(getEnvVar('USERBOT_API_ID'));
export const USERBOT_API_HASH = getEnvVar('USERBOT_API_HASH');
export const USERBOT_PHONE_NUMBER = getEnvVar('USERBOT_PHONE_NUMBER');
export const USERBOT_PASSWORD = process.env.USERBOT_PASSWORD || parsed?.USERBOT_PASSWORD || '';
export const USERBOT_PHONE_CODE = process.env.USERBOT_PHONE_CODE || parsed?.USERBOT_PHONE_CODE || '';

// Legacy BTC payments. These values remain optional so an existing deployment
// can start directly in Telegram Stars mode without changing its environment.
export const BTC_XPUB = process.env.BTC_XPUB || parsed?.BTC_XPUB || '';
export const BTC_YPUB = process.env.BTC_YPUB || parsed?.BTC_YPUB || '';
export const BTC_ZPUB = process.env.BTC_ZPUB || parsed?.BTC_ZPUB || '';
export const BTC_WALLET_ADDRESS =
  process.env.BTC_WALLET_ADDRESS || parsed?.BTC_WALLET_ADDRESS || '';
export const BTC_CONFIGURED = Boolean(
  BTC_WALLET_ADDRESS || BTC_XPUB || BTC_YPUB || BTC_ZPUB,
);

// Base directory for all runtime data inside the container. Docker mounts a
// persistent host directory here.
export const DATA_DIR = '/data';

// error log file path
export const LOG_FILE =
  process.env.LOG_FILE || parsed?.LOG_FILE || path.join(DATA_DIR, 'error.log');

// verbose debugging
/**
 * When `DEBUG_LOG` is truthy all console output is mirrored to
 * `/data/debug.log` (inside the container). The path is fixed so the user
 * does not need to provide it.
 */
export const DEBUG_LOG = (() => {
  const flag = process.env.DEBUG_LOG ?? parsed?.DEBUG_LOG ?? '';
  return ['1', 'true', 'yes'].includes(String(flag).toLowerCase());
})();

// Debug log file path is always relative to the application data directory
export const DEBUG_LOG_FILE = path.join(DATA_DIR, 'debug.log');

// Stealth mode is opt-in. Nothing in this bot registers a story view (there is
// no stories.readStories / incrementStoryViews call anywhere), so the
// Premium-only stealth activation protects nothing and only spends a
// rate-limited request. DISABLE_STEALTH_MODE is still honoured for existing
// deployments and always wins.
const truthy = (value: unknown) => ['1', 'true', 'yes'].includes(String(value ?? '').toLowerCase());
const enableStealthFlag = process.env.ENABLE_STEALTH_MODE ?? parsed?.ENABLE_STEALTH_MODE ?? '';
const disableStealthFlag = process.env.DISABLE_STEALTH_MODE ?? parsed?.DISABLE_STEALTH_MODE ?? '';
export const STEALTH_MODE_ENABLED = truthy(enableStealthFlag) && !truthy(disableStealthFlag);
