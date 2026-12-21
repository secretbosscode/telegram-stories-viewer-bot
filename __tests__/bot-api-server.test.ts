import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

jest.mock('../src/config/env-config', () => ({
  BOT_API_ROOT: '',
  BOT_TOKEN: '1:secret',
  DATA_DIR: '/nonexistent',
}));

import { prepareBotApiServer } from '../src/services/bot-api-server';

const ROOT = 'http://telegram-bot-api:8081';
const CLOUD_LOGOUT = 'https://api.telegram.org/bot1:secret/logOut';
const realFetch = global.fetch;
let dir: string;
let markerFile: string;
let fetchMock: any;

const reply = (body: unknown) => ({ json: async () => body });
const calls = () => fetchMock.mock.calls.map((call: any[]) => call[0]);
const run = (root: string) =>
  prepareBotApiServer({ root, markerFile, token: '1:secret', waitMs: 30, retryMs: 5 });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-api-'));
  markerFile = path.join(dir, 'bot-api-root');
  fetchMock = jest.fn(async () => reply({ ok: true, result: true }));
  global.fetch = fetchMock;
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  global.fetch = realFetch;
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

test('does nothing when no server is configured', async () => {
  await run('');
  expect(fetchMock).not.toHaveBeenCalled();
});

test('logs out of the hosted API once, not on every start', async () => {
  await run(ROOT);
  await run(ROOT);
  expect(calls()).toEqual([ROOT, CLOUD_LOGOUT, ROOT]);
});

test('waits for a server that is still starting', async () => {
  fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
  await run(ROOT);
  expect(calls()).toEqual([ROOT, ROOT, CLOUD_LOGOUT]);
});

test('keeps the hosted session when the new server never answers', async () => {
  fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
  await expect(run(ROOT)).rejects.toThrow('not reachable');
  expect(calls()).not.toContain(CLOUD_LOGOUT);
  expect(fs.existsSync(markerFile)).toBe(false);
});

test('accepts a bot that is already logged out', async () => {
  fetchMock.mockImplementation(async () =>
    reply({ ok: false, error_code: 400, description: 'Logged out' }));
  await run(ROOT);
  expect(fs.readFileSync(markerFile, 'utf8').trim()).toBe(ROOT);
});

test('retries the logout on the next start when it was refused, without leaking the token', async () => {
  fetchMock.mockImplementation(async (url: string) => {
    if (url === ROOT) return reply({});
    throw new Error(`request to ${url} failed`);
  });
  const error: any = await run(ROOT).catch((e) => e);
  expect(error.message).toMatch(/log the bot out/);
  expect(error.message).not.toContain('secret');
  expect(fs.existsSync(markerFile)).toBe(false);
});

test('moving back logs out of the old server and clears the record, even if it is gone', async () => {
  fs.writeFileSync(markerFile, `${ROOT}\n`);
  fetchMock.mockRejectedValue(new Error('ENOTFOUND'));
  await run('');
  expect(calls()).toEqual([`${ROOT}/bot1:secret/logOut`]);
  expect(fs.existsSync(markerFile)).toBe(false);
});
