import { jest } from '@jest/globals';

jest.mock('../src/config/userbot', () => ({ Userbot: { getInstance: jest.fn() } }));
jest.mock('../src/config/env-config', () => ({ BOT_ADMIN_ID: 100, LOG_FILE: '/tmp/test.log' }));
jest.mock('controllers/send-active-stories', () => ({ sendActiveStories: jest.fn() }));
jest.mock('controllers/download-stories', () => ({ mapStories: (stories: any) => stories }));
jest.mock('services/premium-service', () => ({ isUserPremium: (id: string) => id !== '300' }));
jest.mock('index', () => ({ bot: { telegram: { sendMessage: jest.fn(async () => ({})) } } }));
jest.mock('lib/i18n', () => ({ t: () => '' }));

import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { Userbot } from '../src/config/userbot';
import { sendActiveStories } from '../src/controllers/send-active-stories';
import { addMonitor, db, listSentStoryKeysAmong, removeMonitor } from '../src/db';
import {
  checkSingleMonitor,
  deliverLiveRecording,
  handleMonitoredStoryUpdate,
} from '../src/services/monitor-service';
import { getStoryCoverage, startCoverage } from '../src/services/story-coverage';

const send = sendActiveStories as unknown as jest.Mock<any>;
const invoke = jest.fn<any>();
const now = Math.floor(Date.now() / 1000);
const TARGET = '4242';
let activeOnServer: any[] = [];

function story(id: number, extra: object = {}, media: any = new Api.MessageMediaPhoto({})) {
  return new Api.StoryItem({ id, date: now, expireDate: now + 86400, media, ...extra });
}
function update(item: any, peer: any = new Api.PeerUser({ userId: bigInt(TARGET) })) {
  return new Api.UpdateStory({ peer, story: item });
}

beforeEach(() => {
  jest.clearAllMocks();
  activeOnServer = [];
  db.exec('DELETE FROM story_first_seen; DELETE FROM live_story_watches');
  send.mockImplementation(async ({ stories }: any) => stories.map((item: any) => item.id));
  invoke.mockImplementation(async (query: any) => {
    if (query instanceof Api.users.GetUsers) return [{ id: bigInt(TARGET), accessHash: bigInt(9), username: 'target' }];
    if (query instanceof Api.stories.GetPeerStories) return { stories: { stories: activeOnServer } };
    if (query instanceof Api.stories.GetPinnedStories) return { stories: [] };
    if (query instanceof Api.stories.GetStoriesByID) return { stories: activeOnServer };
    return {};
  });
  (Userbot.getInstance as any).mockResolvedValue({ invoke });
});
afterEach(() => {
  for (const id of ['100', '200', '300']) removeMonitor(id, TARGET);
});

test('delivers an update to every entitled subscriber, once', async () => {
  addMonitor('100', TARGET, 'target', '9');
  const second = addMonitor('200', TARGET, 'target', '9');
  addMonitor('300', TARGET, 'target', '9');
  await handleMonitoredStoryUpdate(update(story(1)));
  expect(send.mock.calls.map(([args]: any) => args.task.chatId).sort()).toEqual(['100', '200']);

  // The same story again (an edit), then the hourly check.
  await handleMonitoredStoryUpdate(update(story(1)));
  activeOnServer = [story(1)];
  await checkSingleMonitor(second.id, false);
  expect(send).toHaveBeenCalledTimes(2);
});

test('an hourly check that overlaps a real-time delivery does not send twice', async () => {
  const monitor = addMonitor('100', TARGET, 'target', '9');
  let finish!: () => void;
  send.mockImplementationOnce(async ({ stories }: any) => {
    await new Promise<void>((resolve) => { finish = resolve; });
    return stories.map((item: any) => item.id);
  });
  const realtime = handleMonitoredStoryUpdate(update(story(1)));
  while (!finish) await new Promise((resolve) => setImmediate(resolve));
  activeOnServer = [story(1), story(2)];
  const hourly = checkSingleMonitor(monitor.id, false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  finish();
  await Promise.all([realtime, hourly]);
  expect(send.mock.calls.map(([args]: any) => args.stories.map((item: any) => item.id))).toEqual([[1], [2]]);
});

test('an update that overlaps an hourly delivery does not send twice', async () => {
  const monitor = addMonitor('100', TARGET, 'target', '9');
  let finish!: () => void;
  send.mockImplementationOnce(async ({ stories }: any) => {
    await new Promise<void>((resolve) => { finish = resolve; });
    return stories.map((item: any) => item.id);
  });
  activeOnServer = [story(1)];
  const hourly = checkSingleMonitor(monitor.id, false);
  while (!finish) await new Promise((resolve) => setImmediate(resolve));
  const realtime = handleMonitoredStoryUpdate(update(story(1)));
  finish();
  await Promise.all([realtime, hourly]);
  expect(send).toHaveBeenCalledTimes(1);
});

test('a failed real-time delivery is left for the hourly check', async () => {
  const monitor = addMonitor('100', TARGET, 'target', '9');
  send.mockRejectedValueOnce(new Error('upload failed'));
  await handleMonitoredStoryUpdate(update(story(1)));
  activeOnServer = [story(1)];
  await checkSingleMonitor(monitor.id, false);
  expect(send).toHaveBeenCalledTimes(2);
  expect(listSentStoryKeysAmong(monitor.id, [`1:${now}`])).toHaveLength(1);
});

test('ignores unmonitored accounts, channels, deletions and expired stories', async () => {
  addMonitor('100', TARGET, 'target', '9');
  await handleMonitoredStoryUpdate(update(story(1), new Api.PeerUser({ userId: bigInt(1) })));
  await handleMonitoredStoryUpdate(update(story(1), new Api.PeerChannel({ channelId: bigInt(TARGET) })));
  await handleMonitoredStoryUpdate(update(new Api.StoryItemDeleted({ id: 1 })));
  await handleMonitoredStoryUpdate(update(story(1, { expireDate: now - 10 })));
  expect(send).not.toHaveBeenCalled();
});

test('fetches the full story when the update carries only its ID', async () => {
  addMonitor('100', TARGET, 'target', '9');
  activeOnServer = [story(6)];
  await handleMonitoredStoryUpdate(update(new Api.StoryItemSkipped({ id: 6, date: now, expireDate: now + 60 })));
  expect((send.mock.calls[0]![0] as any).stories[0].id).toBe(6);
});

test('a live story is watched, and its recording is delivered once', async () => {
  const monitor = addMonitor('100', TARGET, 'target', '9');
  const media = new Api.MessageMediaVideoStream({
    call: new Api.InputGroupCall({ id: bigInt(1), accessHash: bigInt(2) }),
  });
  await handleMonitoredStoryUpdate(update(story(7, {}, media)));
  activeOnServer = [story(7, {}, media)];
  await checkSingleMonitor(monitor.id, false);
  expect(send).not.toHaveBeenCalled();
  expect(db.prepare('SELECT peer_id, story_id FROM live_story_watches').all()).toEqual([
    { peer_id: TARGET, story_id: 7 },
  ]);
  expect(await deliverLiveRecording(TARGET, story(7))).toBe(true);
  expect(await deliverLiveRecording(TARGET, story(7))).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
});

test('coverage counts which source noticed each story first', async () => {
  const monitor = addMonitor('100', TARGET, 'target', '9');
  startCoverage(now - 100);
  await handleMonitoredStoryUpdate(update(story(1)));
  // Story 3 was posted before listening began, so it proves nothing.
  activeOnServer = [story(1), story(2), story(3, { date: now - 500 })];
  await checkSingleMonitor(monitor.id, false);
  expect(getStoryCoverage().get(TARGET)).toEqual({ viaUpdate: 1, viaPoll: 1 });
});
