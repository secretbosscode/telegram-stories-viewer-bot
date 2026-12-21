import { beforeEach, describe, expect, jest, test } from '@jest/globals';

const telegram = {
  sendMediaGroup: jest.fn(async () => []),
  sendMessage: jest.fn(async () => ({ message_id: 1 })),
  sendPhoto: jest.fn(async () => ({ message_id: 1 })),
  sendVideo: jest.fn(async (..._args: any[]) => ({ message_id: 1 })),
};
const sendStoryFallbacks: any = jest.fn();

const attributes = [{ className: 'DocumentAttributeVideo', w: 1080, h: 1920, duration: 59.6 }];
const makeVideo = (id: number, bufferSize: number): any => ({
  id,
  mediaType: 'video',
  date: new Date(),
  media: { document: { size: bufferSize * 1024 * 1024, attributes } },
  buffer: Buffer.from('x'),
  bufferSize,
});

/** Loads the senders as they behave with, or without, a self-hosted server. */
function load(root: string) {
  jest.resetModules();
  jest.doMock('config/env-config', () => ({ BOT_ADMIN_ID: 0, BOT_API_ROOT: root, MAX_FILE_MB: 300 }));
  jest.doMock('index', () => ({ bot: { telegram }, GLOBAL_STORIES_PAGE_SIZE: 50 }));
  jest.doMock('lib', () => ({
    chunkMediafiles: (jest.requireActual('../src/lib/helpers') as any).chunkMediafiles,
    sendTemporaryMessage: jest.fn(async () => undefined),
    timeout: jest.fn(async () => null),
  }));
  jest.doMock('lib/i18n', () => ({ t: (_l: string, key: string) => key }));
  jest.doMock('config/userbot', () => ({ Userbot: { getInstance: jest.fn() } }));
  jest.doMock('services/stealth-mode', () => ({ ensureStealthMode: jest.fn() }));
  jest.doMock('services/hidden-stories', () => ({}));
  jest.doMock('controllers/send-message', () => ({ notifyAdmin: jest.fn() }));
  jest.doMock('controllers/story-fallback', () => ({ sendStoryFallbacks }));
  jest.doMock('controllers/download-stories', () => ({
    downloadBudgetMs: () => 1000,
    downloadStories: jest.fn(async () => ({ successCount: 1, failed: [], skipped: [] })),
    mapStories: (stories: any) => stories,
  }));
  const { sendPinnedStories } = require('../src/controllers/send-pinned-stories');
  const { sendPaginatedStories } = require('../src/controllers/send-paginated-stories');
  const { sendGlobalStories } = require('../src/controllers/send-global-stories');
  return { sendPinnedStories, sendPaginatedStories, sendGlobalStories };
}

const task: any = { chatId: '1', link: 'user', linkType: 'username', locale: 'en', initTime: 0 };

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  sendStoryFallbacks.mockImplementation(async (_t: any, stories: any[]) => stories.map((s) => s.id));
});

describe.each(['sendPinnedStories', 'sendPaginatedStories'] as const)('%s', (name) => {
  test('sends a 120 MB video as a file through a self-hosted server', async () => {
    const send = load('http://telegram-bot-api:8081')[name];
    expect(await send({ stories: [makeVideo(1, 120)], task })).toEqual([1]);
    expect(telegram.sendVideo.mock.calls[0]![2]).toMatchObject({
      width: 1080, height: 1920, duration: 60, supports_streaming: true,
    });
    expect(sendStoryFallbacks).not.toHaveBeenCalled();
  });

  test('still sends a link for it through the hosted API', async () => {
    const send = load('')[name];
    expect(await send({ stories: [makeVideo(1, 120)], task })).toEqual([1]);
    expect(telegram.sendVideo).not.toHaveBeenCalled();
    expect(sendStoryFallbacks).toHaveBeenCalledTimes(1);
  });

  test('sends a link for a file over the self-hosted limit', async () => {
    const send = load('http://telegram-bot-api:8081')[name];
    await send({ stories: [makeVideo(1, 2100)], task });
    expect(telegram.sendVideo).not.toHaveBeenCalled();
    expect(sendStoryFallbacks).toHaveBeenCalledTimes(1);
  });
});

test('sendGlobalStories delivers large files only through a self-hosted server', async () => {
  await load('http://telegram-bot-api:8081').sendGlobalStories({ stories: [makeVideo(1, 120)], task });
  expect(telegram.sendVideo).toHaveBeenCalledTimes(1);
  await load('').sendGlobalStories({ stories: [makeVideo(1, 120)], task });
  expect(telegram.sendVideo).toHaveBeenCalledTimes(1);
});
