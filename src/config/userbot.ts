import { TelegramClient, Api } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { Raw } from 'teleproto/events';
import fs from 'fs';
import readline from 'readline';
import path from 'path';
import { recordTimeoutError } from './timeout-monitor';
import {
  withTelegramRetry,
  wrapClientWithRetry,
  isNoWorkersError,
  isNotConnectedError,
} from 'lib/telegram-retry';
import { t } from 'lib/i18n';

import {
  USERBOT_API_HASH,
  USERBOT_API_ID,
  USERBOT_PHONE_NUMBER,
  USERBOT_PASSWORD,
  USERBOT_PHONE_CODE
} from './env-config';
import { handleHiddenStoryUpdate } from 'services/hidden-story-cache';
import { emitStoryUpdate } from 'services/story-updates';

// teleproto's crypto package loads a prebuilt native binary when one is
// installed. The JavaScript and Node implementations do the same work, and
// this process holds a full account login, so only readable code runs here.
process.env.CIFRANTE_NATIVE ??= '0';

/**
 * The watchdog counts errors whose message mentions a timeout or a lost
 * connection. Transport failures during a reconnect (EHOSTUNREACH,
 * ECONNREFUSED, ...) are the same class of problem, so label them before
 * recording.
 */
function asConnectionFailure(error: unknown, context: string): Error {
  const message = (error as any)?.message ?? String(error);
  return new Error(`[Userbot] ${context} failed (connection TIMEOUT class): ${message}`);
}

/** Races a promise against a timer; the timer never keeps the process alive. */
function withTimeout<T>(promise: Promise<T>, ms: number, makeError: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(makeError()), ms);
    timer.unref?.();
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

export class Userbot {
  private static client: TelegramClient | null = null;
  private static initPromise: Promise<TelegramClient> | null = null;
  private static reconnectPromise: Promise<TelegramClient> | null = null;
  private static reconnectStartedAt: number | null = null;
  private static monitor: NodeJS.Timeout | null = null;
  private static checking = false;
  private static healthy = true;
  private static unhealthySince: number | null = null;
  private static readonly CHECK_INTERVAL_MS = 60 * 1000; // 1 minute
  // A health probe that has not answered in this long counts as a failure.
  // Without a bound the probe request simply queued behind a dead connection
  // and never failed, so the watchdog could not trip during a network outage
  // (Aug 29 and Sep 8: host-unreachable to the main data centre).
  private static readonly PROBE_TIMEOUT_MS =
    Number(process.env.USERBOT_PROBE_TIMEOUT_MS) || 30 * 1000;
  // A reconnect that has not completed in this long counts as a failure on
  // every subsequent probe tick, so five minutes of a wedged reconnect exits
  // the process and the container restart policy brings it back clean.
  private static readonly RECONNECT_TIMEOUT_MS =
    Number(process.env.USERBOT_RECONNECT_TIMEOUT_MS) || 2 * 60 * 1000;

  /**
   * False from the first failed probe until a probe succeeds again. Callers
   * that would otherwise walk every request into a timeout (the monitor loop)
   * use this to stand down until the connection is back.
   */
  public static isHealthy(): boolean {
    return Userbot.healthy;
  }

  private static markUnhealthy(): void {
    if (Userbot.healthy) {
      Userbot.unhealthySince = Date.now();
      console.warn('[Userbot] Connection marked unhealthy.');
    }
    Userbot.healthy = false;
  }

  private static markHealthy(): void {
    if (!Userbot.healthy) {
      const downFor = Userbot.unhealthySince ? Math.round((Date.now() - Userbot.unhealthySince) / 1000) : 0;
      console.log(`[Userbot] Connection healthy again after ${downFor}s.`);
    }
    Userbot.healthy = true;
    Userbot.unhealthySince = null;
  }

  /**
   * Force reinitialization of the Telegram client. Useful when the session
   * becomes invalid (e.g. AUTH_KEY_UNREGISTERED) and we need a fresh login.
   */
  public static async reset(): Promise<void> {
    if (Userbot.client) {
      try {
        // destroy() also stops the timers and update handlers of the old client.
        await Userbot.client.destroy();
      } catch (e) {
        console.error('[Userbot] Error while disconnecting:', e);
      }
    }
    Userbot.client = null;
    Userbot.initPromise = null;
  }

  public static async reconnect(reason?: string): Promise<TelegramClient> {
    if (Userbot.reconnectPromise) return Userbot.reconnectPromise;
    Userbot.reconnectStartedAt = Date.now();
    Userbot.reconnectPromise = (async () => {
      const label = reason ? ` (${reason})` : '';
      console.warn(`[Userbot] Reconnecting${label}...`);
      await Userbot.reset();
      return Userbot.getInstance();
    })();
    try {
      return await Userbot.reconnectPromise;
    } finally {
      Userbot.reconnectPromise = null;
      Userbot.reconnectStartedAt = null;
    }
  }

  /**
   * Returns singleton instance of TelegramClient. To avoid a race condition
   * when multiple parts of the app request the client simultaneously, the
   * first call stores the initialization promise and subsequent calls await the
   * same promise until initialization finishes.
   */
  public static async getInstance(): Promise<TelegramClient> {
    if (Userbot.client) return Userbot.client;

    if (!Userbot.initPromise) {
      Userbot.initPromise = initClient()
        .then((client) => {
          Userbot.client = wrapClientWithRetry(client);
          Userbot.initPromise = null;
          return Userbot.client;
        })
        .catch((err) => {
          Userbot.initPromise = null;
          throw err;
        });
    }

    return Userbot.initPromise;
  }

  /** Runs one health probe now. Exposed for tests and explicit checks. */
  public static runConnectionCheck(): Promise<void> {
    return Userbot.checkConnection();
  }

  private static async checkConnection(): Promise<void> {
    // A reconnect that has been in flight too long is itself a failure. The
    // client is null meanwhile, so without this branch the probe skipped every
    // tick and the watchdog could never trip while a reconnect was wedged.
    if (Userbot.reconnectPromise && Userbot.reconnectStartedAt) {
      const inFlightMs = Date.now() - Userbot.reconnectStartedAt;
      if (inFlightMs > Userbot.RECONNECT_TIMEOUT_MS) {
        Userbot.markUnhealthy();
        recordTimeoutError(
          new Error(`[Userbot] Reconnect TIMEOUT: still in flight after ${Math.round(inFlightMs / 1000)}s`),
        );
      }
      return;
    }
    if (Userbot.checking) return;
    Userbot.checking = true;
    try {
      if (!Userbot.client) {
        // No client: a reconnect failed fast (e.g. client.start rejected with
        // EHOSTUNREACH) or startup never completed. Nothing else will bring one
        // up while the monitor loop is standing down on isHealthy(), so do it
        // here, bounded, and count each failed attempt so the watchdog can
        // still trip on an idle deployment.
        try {
          await withTimeout(
            Userbot.getInstance(),
            Userbot.RECONNECT_TIMEOUT_MS,
            () => new Error(`[Userbot] Reconnect TIMEOUT after ${Math.round(Userbot.RECONNECT_TIMEOUT_MS / 1000)}s (no client)`),
          );
        } catch (err) {
          console.error('[Userbot] Could not re-establish the client:', err);
          Userbot.markUnhealthy();
          recordTimeoutError(asConnectionFailure(err, 'Client re-establishment'));
          return;
        }
      }
      const client = Userbot.client;
      if (!client) return;
      await withTimeout(
        client.invoke(new Api.updates.GetState()),
        Userbot.PROBE_TIMEOUT_MS,
        () => new Error(`[Userbot] Connection probe TIMEOUT after ${Math.round(Userbot.PROBE_TIMEOUT_MS / 1000)}s`),
      );
      Userbot.markHealthy();
    } catch (err) {
      if (isNoWorkersError(err)) {
        console.warn('[Userbot] Connection check: No workers running. Retrying later.');
        return;
      }
      console.error('[Userbot] Connection check failed:', err);
      Userbot.markUnhealthy();
      recordTimeoutError(isNotConnectedError(err) ? asConnectionFailure(err, 'Probe') : err);
      try {
        await withTimeout(
          Userbot.reconnect('connection check'),
          Userbot.RECONNECT_TIMEOUT_MS,
          () => new Error(`[Userbot] Reconnect TIMEOUT after ${Math.round(Userbot.RECONNECT_TIMEOUT_MS / 1000)}s`),
        );
        console.log('[Userbot] Reconnected after connection failure; awaiting a clean probe.');
      } catch (re) {
        console.error('[Userbot] Reconnection attempt failed:', re);
        recordTimeoutError(asConnectionFailure(re, 'Reconnect'));
      }
    } finally {
      Userbot.checking = false;
    }
  }

  public static startConnectionMonitor(): void {
    if (Userbot.monitor) return;
    Userbot.monitor = setInterval(() => {
      Userbot.checkConnection().catch((e) =>
        console.error('[Userbot] Connection monitor error:', e)
      );
    }, Userbot.CHECK_INTERVAL_MS);
    // The check must never be the only thing keeping the process alive: it
    // held the jest worker open after every run and would hold a shutting-down
    // process past its grace period.
    Userbot.monitor.unref?.();
  }

  public static stopConnectionMonitor(): void {
    if (!Userbot.monitor) return;
    clearInterval(Userbot.monitor);
    Userbot.monitor = null;
  }
}

async function initClient() {
  // Load the stored session string from /data if it exists
  const sessionFile = path.join('/data', 'userbot-session');
  let sessionStr = '';
  try {
    sessionStr = fs.readFileSync(sessionFile, 'utf8');
  } catch {}
  const stringSession = new StringSession(sessionStr);

  const client = new TelegramClient(
    stringSession,
    USERBOT_API_ID,
    USERBOT_API_HASH,
    {
      connectionRetries: 5,
    }
  );

  const password = USERBOT_PASSWORD || '';
  let phoneCode = USERBOT_PHONE_CODE || '';
  const locale = process.env.BOT_LOCALE || 'en';

  const promptInput = async (query: string): Promise<string> => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) =>
      rl.question(query, (answer) => {
        rl.close();
        resolve(answer.trim());
      }),
    );
  };

  await client.start({
    phoneNumber: USERBOT_PHONE_NUMBER,
    password: async () => {
      if (password) return password;
      return promptInput(t(locale, 'userbot.prompt2fa'));
    },
    phoneCode: async (_isCodeViaApp?: boolean) => {
      if (!phoneCode) {
        phoneCode = await promptInput(t(locale, 'userbot.promptCode'));
      }
      if (!phoneCode) throw new Error('USERBOT_PHONE_CODE is required for first login!');
      return phoneCode;
    },
    onError: (err) => {
      console.log('error', err);
      recordTimeoutError(err);
    },
  });

  console.log('You should now be connected.');
  const saved = client.session.save() as unknown as string;
  // Never log the session string: it is a full, password-free credential for
  // the userbot account. Persist it to disk with owner-only permissions.
  try {
    fs.writeFileSync(sessionFile, saved, { mode: 0o600 });
  } catch (err) {
    console.error('[Userbot] Failed to write session', err);
  }
  await withTelegramRetry(() => client.sendMessage('me', { message: 'Hi!' }));

  const storyUpdateHandler = async (update: Api.TypeUpdate) => {
    if (update instanceof Api.UpdateStory || update instanceof Api.UpdateStoryID) {
      try {
        await handleHiddenStoryUpdate(client, update);
      } catch (err) {
        console.error('[Userbot] Hidden story cache handler error:', err);
      }
      if (update instanceof Api.UpdateStory) await emitStoryUpdate(update);
    }
  };

  const storyApi = Api as typeof Api & {
    UpdateStory?: typeof Api.UpdateStory;
    UpdateStoryID?: typeof Api.UpdateStoryID;
  };

  if (
    typeof (client as any).addEventHandler === 'function' &&
    storyApi.UpdateStory &&
    storyApi.UpdateStoryID
  ) {
    client.addEventHandler(
      storyUpdateHandler,
      new Raw({ types: [storyApi.UpdateStory, storyApi.UpdateStoryID] }),
    );
  }
  return client;
}

export async function initUserbot() {
  await Userbot.getInstance(); // init
  Userbot.startConnectionMonitor();
  console.log('userbot initiated');
}
