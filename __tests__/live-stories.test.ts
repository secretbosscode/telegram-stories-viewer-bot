import { jest } from '@jest/globals';

jest.mock('config/userbot', () => ({
  Userbot: { getInstance: jest.fn(), isHealthy: () => true },
}));
jest.mock('config/env-config', () => ({ BOT_ADMIN_ID: 0, LOG_FILE: '/tmp/test.log' }));
jest.mock('controllers/send-active-stories', () => ({ sendActiveStories: jest.fn() }));
jest.mock('controllers/download-stories', () => ({ mapStories: (stories: any) => stories }));
jest.mock('index', () => ({ bot: { telegram: { sendMessage: jest.fn(async () => ({})) } } }));
jest.mock('lib/i18n', () => ({ t: (_locale: string, key: string) => key }));

import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { Userbot } from 'config/userbot';
import { sendActiveStories } from 'controllers/send-active-stories';
import { db } from 'db';
import { bot } from 'index';
import {
  MAX_LIVE_WATCHES_PER_CHAT,
  checkLiveStories,
  handleRequestedLiveStories,
  startLiveStoryPolling,
  stopLiveStoryPolling,
  watchLiveStoryForMonitors,
} from 'services/live-stories';

const send = sendActiveStories as unknown as jest.Mock<any>;
const sendMessage = bot.telegram.sendMessage as unknown as jest.Mock<any>;
const deliverToMonitors = jest.fn<any>();
const now = Math.floor(Date.now() / 1000);

const user = new Api.User({ id: bigInt(55), accessHash: bigInt(77) });
const task: any = { chatId: '1', link: '@streamer', linkType: 'username', locale: 'en', initTime: 0 };

function liveStory(id: number) {
  return new Api.StoryItem({
    id, date: now, expireDate: now + 86400,
    media: new Api.MessageMediaVideoStream({
      call: new Api.InputGroupCall({ id: bigInt(1), accessHash: bigInt(2) }),
    }),
  });
}

function recording(id: number) {
  return new Api.StoryItem({
    id, date: now, expireDate: now + 86400,
    media: new Api.MessageMediaDocument({
      document: new Api.Document({
        id: bigInt(9), accessHash: bigInt(8), fileReference: Buffer.alloc(1), date: now,
        mimeType: 'video/mp4', size: bigInt(1000), dcId: 2, attributes: [],
      }),
    }),
  });
}

const invoke = jest.fn<any>();
const watches = () => db.prepare('SELECT * FROM live_story_watches').all() as any[];
const messages = () => sendMessage.mock.calls.map((call: any[]) => call[1]);

beforeEach(() => {
  jest.clearAllMocks();
  db.exec('DELETE FROM live_story_watches');
  (Userbot.getInstance as any).mockResolvedValue({ invoke });
  startLiveStoryPolling(deliverToMonitors as any);
});
afterAll(() => stopLiveStoryPolling());

test('sends a requester the recording once the live story ends', async () => {
  await handleRequestedLiveStories(task, user, [liveStory(4)], true);
  expect(messages()).toEqual(['live.willSend']);

  invoke.mockResolvedValue({ stories: [liveStory(4)] });
  await checkLiveStories();
  expect(send).not.toHaveBeenCalled();
  expect(watches()).toHaveLength(1);

  invoke.mockResolvedValue({ stories: [recording(4)] });
  send.mockResolvedValue([4]);
  await checkLiveStories();
  expect(send).toHaveBeenCalledTimes(1);
  const request = invoke.mock.calls[0]![0] as any;
  expect(String(request.peer.userId)).toBe('55');
  expect(String(request.peer.accessHash)).toBe('77');
  expect(watches()).toHaveLength(0);
});

test('only tells a requester who would have to pay to ask again later', async () => {
  expect(await handleRequestedLiveStories(task, user, [liveStory(4)], false)).toBe(true);
  expect(messages()).toEqual(['live.askLater']);
  expect(watches()).toHaveLength(0);
});

test('says nothing when no story is live', async () => {
  expect(await handleRequestedLiveStories(task, user, [recording(4)], true)).toBe(false);
  expect(sendMessage).not.toHaveBeenCalled();
});

test('limits how many live stories one chat can wait for', async () => {
  const stories = Array.from({ length: MAX_LIVE_WATCHES_PER_CHAT + 3 }, (_, i) => liveStory(i + 1));
  await handleRequestedLiveStories(task, user, stories, true);
  expect(watches()).toHaveLength(MAX_LIVE_WATCHES_PER_CHAT);
});

test('tells the requester when the live story was deleted', async () => {
  await handleRequestedLiveStories(task, user, [liveStory(4)], true);
  invoke.mockResolvedValue({ stories: [new Api.StoryItemDeleted({ id: 4 })] });
  await checkLiveStories();
  expect(messages()).toEqual(['live.willSend', 'live.noRecording']);
  expect(watches()).toHaveLength(0);
});

test('a failed delivery is retried, then given up', async () => {
  await handleRequestedLiveStories(task, user, [liveStory(4)], true);
  invoke.mockResolvedValue({ stories: [recording(4)] });
  send.mockRejectedValue(new Error('upload failed'));
  await checkLiveStories();
  await checkLiveStories();
  expect(watches()).toHaveLength(1);
  await checkLiveStories();
  expect(watches()).toHaveLength(0);
  expect(messages()).toContain('live.noRecording');
});

test('hands a monitored recording to the monitors and keeps it until all have it', async () => {
  watchLiveStoryForMonitors('55', '77', 4);
  watchLiveStoryForMonitors('55', '77', 4);
  expect(watches()).toHaveLength(1);
  invoke.mockResolvedValue({ stories: [recording(4)] });
  deliverToMonitors.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await checkLiveStories();
  expect(watches()).toHaveLength(1);
  await checkLiveStories();
  expect(watches()).toHaveLength(0);
  expect(deliverToMonitors.mock.calls[0]![0]).toBe('55');
});

test('stops waiting when no recording appears', async () => {
  watchLiveStoryForMonitors('55', '77', 4);
  db.exec(`UPDATE live_story_watches SET created_at = ${now - 49 * 3600}`);
  invoke.mockResolvedValue({ stories: [] });
  await checkLiveStories();
  expect(watches()).toHaveLength(0);
});

test('an unreachable account does not block the others', async () => {
  watchLiveStoryForMonitors('55', '77', 4);
  watchLiveStoryForMonitors('56', '78', 5);
  invoke
    .mockRejectedValueOnce(new Error('PEER_ID_INVALID'))
    .mockResolvedValueOnce({ stories: [recording(5)] });
  deliverToMonitors.mockResolvedValue(true);
  await checkLiveStories();
  expect(watches().map((row) => row.peer_id)).toEqual(['55']);
});
