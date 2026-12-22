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

function load() {
  jest.resetModules();
  jest.doMock('config/env-config', () => ({ BOT_ADMIN_ID: 0 }));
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
  test('sends a video under 50 MB as a file, with its size and length', async () => {
    const send = load()[name];
    expect(await send({ stories: [makeVideo(1, 40)], task })).toEqual([1]);
    expect(telegram.sendVideo.mock.calls[0]![2]).toMatchObject({
      width: 1080, height: 1920, duration: 60, supports_streaming: true,
    });
    expect(sendStoryFallbacks).not.toHaveBeenCalled();
  });

  test('sends a link for a video over 50 MB', async () => {
    const send = load()[name];
    expect(await send({ stories: [makeVideo(1, 120)], task })).toEqual([1]);
    expect(telegram.sendVideo).not.toHaveBeenCalled();
    expect(sendStoryFallbacks).toHaveBeenCalledTimes(1);
  });
});
