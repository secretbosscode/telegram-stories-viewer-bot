import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { Userbot } from 'config/userbot';
import { db, hasBlockedBot } from 'db';
import { bot } from 'index';
import { t } from 'lib/i18n';
import { mapStories } from 'controllers/download-stories';
import { sendActiveStories } from 'controllers/send-active-stories';
import type { UserInfo } from 'types';

/**
 * A live story carries a group call instead of a file. When it ends, Telegram
 * replaces that call with a video recording on the same story ID, so a live
 * story is remembered here and fetched again until the recording appears.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS live_story_watches (
    peer_type TEXT NOT NULL,
    peer_id TEXT NOT NULL,
    access_hash TEXT NOT NULL,
    story_id INTEGER NOT NULL,
    chat_id TEXT NOT NULL,
    task TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (peer_type, peer_id, story_id, chat_id)
  );
`);

/** chat_id of a watch that belongs to the monitors of a target, not one chat. */
const MONITOR_CHAT = '';
const POLL_INTERVAL_MS = 2 * 60 * 1000;
const GIVE_UP_SECONDS = 48 * 60 * 60;
const MAX_DELIVERY_ATTEMPTS = 3;
export const MAX_LIVE_WATCHES_PER_CHAT = 10;

interface WatchRow {
  peer_type: 'user' | 'channel';
  peer_id: string;
  access_hash: string;
  story_id: number;
  chat_id: string;
  task: string | null;
  attempts: number;
  created_at: number;
}

type LivePeer = Pick<WatchRow, 'peer_type' | 'peer_id' | 'access_hash'>;

/** Delivers a recording to a target's subscribers; false means try again. */
type MonitorDelivery = (targetId: string, story: Api.TypeStoryItem) => Promise<boolean>;

let deliverToMonitors: MonitorDelivery | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let polling = false;

export function isLiveStory(story: any): boolean {
  return story?.media?.className === 'MessageMediaVideoStream';
}

function hasRecording(story: any): boolean {
  return Boolean(story?.media?.document?.mimeType?.startsWith('video/'));
}

function isDeleted(story: any): boolean {
  return story?.className === 'StoryItemDeleted';
}

function addWatch(peer: LivePeer, storyId: number, chatId: string, task: UserInfo | null): void {
  db.prepare(
    `INSERT OR IGNORE INTO live_story_watches
       (peer_type, peer_id, access_hash, story_id, chat_id, task, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    peer.peer_type,
    peer.peer_id,
    peer.access_hash,
    storyId,
    chatId,
    task ? JSON.stringify(task) : null,
    Math.floor(Date.now() / 1000),
  );
}

function removeWatch(row: WatchRow): void {
  db.prepare(
    `DELETE FROM live_story_watches
      WHERE peer_type = ? AND peer_id = ? AND story_id = ? AND chat_id = ?`,
  ).run(row.peer_type, row.peer_id, row.story_id, row.chat_id);
}

function toLivePeer(entity: any): LivePeer | null {
  const accessHash = entity?.accessHash;
  if (accessHash === undefined || accessHash === null) return null;
  const type = entity.className === 'User' ? 'user' : entity.className === 'Channel' ? 'channel' : null;
  if (!type) return null;
  return { peer_type: type, peer_id: String(entity.id), access_hash: String(accessHash) };
}

function toInputPeer(row: LivePeer): Api.TypeInputPeer {
  return row.peer_type === 'user'
    ? new Api.InputPeerUser({ userId: bigInt(row.peer_id), accessHash: bigInt(row.access_hash) })
    : new Api.InputPeerChannel({ channelId: bigInt(row.peer_id), accessHash: bigInt(row.access_hash) });
}

export function watchLiveStoryForMonitors(targetId: string, accessHash: string, storyId: number): void {
  addWatch({ peer_type: 'user', peer_id: targetId, access_hash: accessHash }, storyId, MONITOR_CHAT, null);
}

/**
 * Watches the live stories in a requested result and tells the requester what
 * will happen. Requesters who would have to pay are only told to ask again: a
 * recording cannot be sold before it exists.
 *
 * @returns whether the requester was told about a live story.
 */
export async function handleRequestedLiveStories(
  task: UserInfo,
  entity: unknown,
  stories: Api.TypeStoryItem[],
  mayDeliverFree: boolean,
): Promise<boolean> {
  const live = stories.filter(isLiveStory);
  if (live.length === 0) return false;

  let watching = false;
  const peer = toLivePeer(entity);
  if (mayDeliverFree && peer) {
    const existing = db
      .prepare(`SELECT peer_id, story_id FROM live_story_watches WHERE chat_id = ?`)
      .all(task.chatId) as { peer_id: string; story_id: number }[];
    let free = MAX_LIVE_WATCHES_PER_CHAT - existing.length;
    for (const story of live) {
      if (existing.some((row) => row.peer_id === peer.peer_id && row.story_id === story.id)) {
        watching = true;
        continue;
      }
      if (free <= 0) continue;
      addWatch(peer, story.id, task.chatId, task);
      free -= 1;
      watching = true;
    }
  }

  await bot.telegram.sendMessage(
    task.chatId,
    t(task.locale, watching ? 'live.willSend' : 'live.askLater', { user: task.link }),
    { link_preview_options: { is_disabled: true } },
  );
  return true;
}

async function deliverToRequester(row: WatchRow, story: Api.TypeStoryItem): Promise<boolean> {
  const task = JSON.parse(row.task!) as UserInfo;
  const delivered = await sendActiveStories({
    stories: mapStories([story]),
    // Without monitorDelivery an ordinary request would page the results.
    task: { ...task, initTime: Date.now(), monitorDelivery: true } as UserInfo,
  });
  return delivered.length > 0;
}

/** Ends a watch that will never produce a recording. */
async function abandonWatch(row: WatchRow, reason: string): Promise<void> {
  console.warn(`[LiveStories] Giving up on live story ${row.story_id} of ${row.peer_id}: ${reason}.`);
  removeWatch(row);
  if (row.chat_id === MONITOR_CHAT) return;
  const task = JSON.parse(row.task!) as UserInfo;
  await bot.telegram.sendMessage(row.chat_id, t(task.locale, 'live.noRecording', { user: task.link }), {
    link_preview_options: { is_disabled: true },
  });
}

async function settleWatch(row: WatchRow, story: Api.TypeStoryItem | undefined): Promise<void> {
  if (row.chat_id !== MONITOR_CHAT && hasBlockedBot(row.chat_id)) {
    removeWatch(row);
    return;
  }
  if (isDeleted(story)) return abandonWatch(row, 'the story was deleted');
  if (story && hasRecording(story)) {
    // Counted first: a crash during delivery must not repeat on every restart.
    db.prepare(
      `UPDATE live_story_watches SET attempts = attempts + 1
        WHERE peer_type = ? AND peer_id = ? AND story_id = ? AND chat_id = ?`,
    ).run(row.peer_type, row.peer_id, row.story_id, row.chat_id);
    if (row.attempts >= MAX_DELIVERY_ATTEMPTS) return abandonWatch(row, 'delivery kept failing');
    let delivered = false;
    try {
      delivered = row.chat_id === MONITOR_CHAT
        ? Boolean(deliverToMonitors && (await deliverToMonitors(row.peer_id, story)))
        : await deliverToRequester(row, story);
    } catch (error) {
      console.error(`[LiveStories] Could not deliver the recording of story ${row.story_id}:`, error);
    }
    if (delivered) {
      removeWatch(row);
    } else if (row.attempts + 1 >= MAX_DELIVERY_ATTEMPTS) {
      await abandonWatch(row, `delivery failed ${MAX_DELIVERY_ATTEMPTS} times`);
    }
    return;
  }
  // Still live, being processed, or omitted from this reply: ask again later.
  if (Math.floor(Date.now() / 1000) - row.created_at > GIVE_UP_SECONDS) {
    await abandonWatch(row, 'no recording appeared');
  }
}

/** Checks every watched live story once. */
export async function checkLiveStories(): Promise<void> {
  if (polling || !Userbot.isHealthy()) return;
  polling = true;
  try {
    const rows = db.prepare(`SELECT * FROM live_story_watches`).all() as WatchRow[];
    const byPeer = new Map<string, WatchRow[]>();
    for (const row of rows) {
      const key = `${row.peer_type}:${row.peer_id}`;
      byPeer.set(key, [...(byPeer.get(key) ?? []), row]);
    }
    for (const group of byPeer.values()) {
      try {
        const client = await Userbot.getInstance();
        const response = await client.invoke(
          new Api.stories.GetStoriesByID({
            peer: toInputPeer(group[0]!),
            id: [...new Set(group.map((row) => row.story_id))],
          }),
        );
        const byId = new Map(response.stories.map((story) => [story.id, story]));
        for (const row of group) await settleWatch(row, byId.get(row.story_id));
      } catch (error) {
        console.error(`[LiveStories] Could not check ${group[0]!.peer_id}:`, error);
      }
    }
  } finally {
    polling = false;
  }
}

export function startLiveStoryPolling(monitorDelivery: MonitorDelivery): void {
  deliverToMonitors = monitorDelivery;
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    checkLiveStories().catch((error) => console.error('[LiveStories] Check failed:', error));
  }, POLL_INTERVAL_MS);
  pollTimer.unref?.();
}

export function stopLiveStoryPolling(): void {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}
