import fs from 'fs';
import path from 'path';
import { BOT_API_ROOT, BOT_TOKEN, DATA_DIR } from 'config/env-config';

const CLOUD_API_ROOT = 'https://api.telegram.org';
const REQUEST_TIMEOUT_MS = 15_000;

/** Remembers which self-hosted server the bot was last moved to. */
const markerPath = () => path.join(DATA_DIR, 'bot-api-root');

export interface BotApiServerOptions {
  root?: string;
  token?: string;
  markerFile?: string;
  waitMs?: number;
  retryMs?: number;
}

function readMarker(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

/** Resolves once anything answers HTTP at `root`; the status does not matter. */
async function waitForServer(root: string, waitMs: number, retryMs: number): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await fetch(root, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      return;
    } catch {
      if (Date.now() >= deadline) {
        throw new Error(`Bot API server at ${root} is not reachable. Is its container running?`);
      }
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

/** Logs the bot out of one server. Already being logged out counts as success. */
async function logOut(root: string, token: string): Promise<void> {
  let body: { ok?: boolean; description?: string };
  try {
    const response = await fetch(`${root}/bot${token}/logOut`, {
      method: 'POST',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    body = (await response.json()) as typeof body;
  } catch {
    // The original error can carry the request URL, which contains the token.
    throw new Error(`Could not reach ${root} to log the bot out.`);
  }
  if (!body.ok && !/logged out/i.test(body.description ?? '')) {
    throw new Error(`${root} refused to log the bot out: ${body.description ?? 'unknown error'}`);
  }
}

/**
 * Moves the bot between Telegram's hosted Bot API and the self-hosted server
 * named by BOT_API_ROOT. Telegram requires a logOut on the server being left,
 * and refuses a new login on its hosted server for 10 minutes after one, so
 * the call is made once per move and recorded in /data rather than on every
 * start. The hosted session is only dropped after the new server has answered.
 */
export async function prepareBotApiServer({
  root = BOT_API_ROOT,
  token = BOT_TOKEN,
  markerFile = markerPath(),
  waitMs = 60_000,
  retryMs = 1_000,
}: BotApiServerOptions = {}): Promise<void> {
  const previous = readMarker(markerFile);

  if (!root) {
    if (!previous) return;
    console.log(`[BotApi] No Bot API server is in use; moving back from ${previous} to Telegram's hosted Bot API.`);
    // Best effort: the old container is often gone by now.
    await logOut(previous, token).catch((error) => console.warn(`[BotApi] ${error.message}`));
    fs.rmSync(markerFile, { force: true });
    return;
  }

  await waitForServer(root, waitMs, retryMs);
  if (!previous) {
    await logOut(CLOUD_API_ROOT, token);
    console.log("[BotApi] Logged out of Telegram's hosted Bot API.");
  }
  if (previous !== root) fs.writeFileSync(markerFile, `${root}\n`);
  console.log(`[BotApi] Using the Bot API server at ${root}.`);
}
