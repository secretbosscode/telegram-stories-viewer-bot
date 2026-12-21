/**
 * Checks that the saved userbot login works with the installed Telegram
 * library. Only reads: it starts no bot, sends no message, marks no story as
 * viewed, and does not write to /data.
 *
 *   node dist/tools/check-userbot.js [@username]
 *
 * Stop the bot first. Telegram can revoke a login that is used from two
 * network addresses at once.
 */
import fs from 'fs';
import path from 'path';
import { Api, TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { DATA_DIR, USERBOT_API_HASH, USERBOT_API_ID } from 'config/env-config';

process.env.CIFRANTE_NATIVE ??= '0';

const TIME_LIMIT_MS = 2 * 60 * 1000;

function pass(message: string): void {
  console.log(`PASS  ${message}`);
}

async function checkStories(client: TelegramClient, username: string): Promise<void> {
  const peer = await client.getInputEntity(username);
  const [active, pinned] = await Promise.all([
    client.invoke(new Api.stories.GetPeerStories({ peer })),
    client.invoke(new Api.stories.GetPinnedStories({ peer })),
  ]);
  const stories = [...active.stories.stories, ...pinned.stories];
  pass(`Read ${active.stories.stories.length} active and ${pinned.stories.length} pinned stories of ${username}.`);

  const downloadable = stories.find(
    (story): story is Api.StoryItem =>
      story instanceof Api.StoryItem &&
      (story.media instanceof Api.MessageMediaPhoto || story.media instanceof Api.MessageMediaDocument),
  );
  if (!downloadable) {
    console.log('SKIP  No story to download. Try an account that has one.');
    return;
  }
  const file = await client.downloadMedia(downloadable.media);
  if (!Buffer.isBuffer(file) || file.length === 0) throw new Error('The story downloaded as an empty file.');
  pass(`Downloaded story ${downloadable.id} (${Math.ceil(file.length / 1024)} KB).`);
}

async function main(): Promise<void> {
  const saved = fs.readFileSync(path.join(DATA_DIR, 'userbot-session'), 'utf8').trim();
  const client = new TelegramClient(new StringSession(saved), USERBOT_API_ID, USERBOT_API_HASH, {
    connectionRetries: 3,
  });
  try {
    await client.connect();
    if (!(await client.checkAuthorization())) throw new Error('Telegram did not accept the saved login.');
    pass('Telegram accepted the saved login.');
    await client.invoke(new Api.updates.GetState());
    pass('The health check request works.');
    const username = process.argv[2];
    if (username) await checkStories(client, username);
    else console.log('SKIP  Add a @username to also test reading and downloading stories.');
  } finally {
    await client.destroy();
  }
}

const timer = setTimeout(() => {
  console.error(`FAIL  No answer from Telegram within ${TIME_LIMIT_MS / 1000} seconds.`);
  process.exit(1);
}, TIME_LIMIT_MS);

main()
  .then(() => {
    console.log('All checks passed.');
    process.exitCode = 0;
  })
  .catch((error) => {
    console.error('FAIL ', error?.message ?? error);
    process.exitCode = 1;
  })
  .finally(() => clearTimeout(timer));
