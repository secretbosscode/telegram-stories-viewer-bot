import { jest } from '@jest/globals';

// Must be set before the module under test is imported.
process.env.STORY_DOWNLOAD_TIMEOUT_MS = '40';

const reconnect = jest.fn(async () => undefined);
jest.mock('../src/config/userbot', () => ({
  Userbot: { getInstance: jest.fn(), reconnect },
}));
jest.mock('../src/config/env-config', () => ({ BOT_API_ROOT: '' }));
jest.mock('../src/services/stealth-mode', () => ({ ensureStealthMode: jest.fn(async () => false) }));

import { Userbot } from '../src/config/userbot';
import { downloadBudgetMs, downloadStories } from '../src/controllers/download-stories';

test('a download that never completes fails that story instead of hanging the batch', async () => {
  const downloadMedia = jest.fn(() => new Promise<Buffer>(() => undefined)); // never settles
  (Userbot.getInstance as any).mockResolvedValue({ downloadMedia });

  const stories: any[] = [
    { id: 1, media: {}, mediaType: 'photo' },
    { id: 2, media: {}, mediaType: 'photo' },
  ];
  const started = Date.now();
  const result = await downloadStories(stories as any, 'active');
  const elapsed = Date.now() - started;

  expect(result.successCount).toBe(0);
  expect(result.failed.map((s) => s.id).sort()).toEqual([1, 2]);
  expect(stories[0].downloadError).toMatch(/timed out/);
  // Two attempts per story. The client is replaced after every stalled
  // attempt, including the final one, so a wedged sender is never handed on.
  expect(downloadMedia).toHaveBeenCalledTimes(4);
  expect(reconnect).toHaveBeenCalledTimes(4);
  // Bounded: well under a second at a 40 ms timeout, not forever.
  expect(elapsed).toBeLessThan(2000);
});

test('a download that recovers after one stall succeeds', async () => {
  reconnect.mockClear();
  let calls = 0;
  const downloadMedia = jest.fn(() => {
    calls += 1;
    return calls === 1
      ? new Promise<Buffer>(() => undefined)
      : Promise.resolve(Buffer.from('media'));
  });
  (Userbot.getInstance as any).mockResolvedValue({ downloadMedia });

  const stories: any[] = [{ id: 7, media: {}, mediaType: 'video' }];
  const result = await downloadStories(stories as any, 'active');

  expect(result.successCount).toBe(1);
  expect(stories[0].downloadStatus).toBe('success');
  expect(reconnect).toHaveBeenCalledTimes(1);
});

test('an aborted request does not start a retry after a stalled attempt', async () => {
  reconnect.mockClear();
  const downloadMedia = jest.fn(() => new Promise<Buffer>(() => undefined));
  (Userbot.getInstance as any).mockResolvedValue({ downloadMedia });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10); // aborts while the first attempt is stalled

  const stories: any[] = [{ id: 9, media: {}, mediaType: 'photo' }];
  const result = await downloadStories(stories as any, 'active', undefined, controller.signal);

  expect(result.failed.map((s) => s.id)).toEqual([9]);
  expect(stories[0].downloadError).toBe('aborted');
  expect(downloadMedia).toHaveBeenCalledTimes(1);
  // The wedged client is still replaced, but no second download is started.
  expect(reconnect).toHaveBeenCalledTimes(1);
});

test('a recording too large to hold in memory is reported as failed, not downloaded', async () => {
  const downloadMedia = jest.fn();
  (Userbot.getInstance as any).mockResolvedValue({ downloadMedia });
  const stories: any[] = [
    { id: 8, mediaType: 'video', date: new Date(), media: { document: { size: 400 * 1024 * 1024 } } },
  ];
  const result = await downloadStories(stories, 'active');
  expect(downloadMedia).not.toHaveBeenCalled();
  expect(result.failed.map((story) => story.id)).toEqual([8]);
});

test('a slow download that keeps receiving data is not cut off', async () => {
  reconnect.mockClear();
  // Runs for ~150 ms against a 40 ms limit, with data every 15 ms.
  const downloadMedia = jest.fn(async (_media: any, { progressCallback }: any) => {
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      progressCallback();
    }
    return Buffer.from('large');
  });
  (Userbot.getInstance as any).mockResolvedValue({ downloadMedia });
  const onProgress = jest.fn();

  const result = await downloadStories([{ id: 3, media: {}, mediaType: 'video' }] as any, 'pinned', onProgress);

  expect(result.successCount).toBe(1);
  expect(downloadMedia).toHaveBeenCalledTimes(1);
  expect(reconnect).not.toHaveBeenCalled();
  expect(onProgress).toHaveBeenCalledTimes(11);
});

test('the download budget grows with file size, within bounds', () => {
  const story = (mb: number) => ({ media: { document: { size: mb * 1024 * 1024 } } }) as any;
  expect(downloadBudgetMs([{ media: {} } as any, story(10)])).toBe(5 * 60 * 1000);
  expect(downloadBudgetMs([story(100)])).toBeCloseTo(409_600);
  expect(downloadBudgetMs([story(1500)])).toBe(9 * 60 * 1000);
});

test('a download broken by another one replacing the client retries without replacing it again', async () => {
  reconnect.mockClear();
  const first = { downloadMedia: jest.fn(async () => { throw new Error('Disconnected from dc 2'); }) };
  const second = { downloadMedia: jest.fn(async () => Buffer.from('ok')) };
  (Userbot.getInstance as any)
    .mockReset()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(first)
    .mockResolvedValue(second);
  const result = await downloadStories([{ id: 5, media: {}, mediaType: 'video' }] as any, 'active');
  expect(result.successCount).toBe(1);
  expect(reconnect).not.toHaveBeenCalled();
});
