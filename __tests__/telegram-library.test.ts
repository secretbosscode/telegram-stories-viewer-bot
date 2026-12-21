/**
 * Runs the real Telegram library, which the other suites mock or only use for
 * its types, to check the parts the bot relies on.
 */
jest.mock('config/userbot', () => ({ Userbot: {} }));
jest.mock('config/env-config', () => ({ BOT_ADMIN_ID: 0, LOG_FILE: '/tmp/test.log' }));
jest.mock('index', () => ({ bot: {} }));

import bigInt from 'big-integer';
import { Api, TelegramClient } from 'teleproto';
import { FloodWaitError, RPCMessageToError } from 'teleproto/errors';
import { Raw } from 'teleproto/events';
import { StringSession } from 'teleproto/sessions';
import { BinaryReader } from 'teleproto/extensions';

import { isNoWorkersError, isNotConnectedError } from 'lib/telegram-retry';
import { isUsernameGoneError } from 'services/monitor-service';

// Same layout the previous library (telegram 2.26.22) wrote to /data/userbot-session.
const address = Buffer.from('149.154.167.51');
const saved = '1' + Buffer.concat([
  Buffer.from([2]), Buffer.from([0, address.length]), address, Buffer.from([1, 187]), Buffer.alloc(256, 7),
]).toString('base64');

test('a session saved by the previous library loads and saves unchanged', async () => {
  const session = new StringSession(saved);
  await session.load();
  expect(session.dcId).toBe(2);
  expect(session.save()).toBe(saved);
});

test('live stories can be read from the wire', () => {
  const story = new Api.StoryItem({
    id: 1, date: 2, expireDate: 3,
    media: new Api.MessageMediaVideoStream({
      call: new Api.InputGroupCall({ id: bigInt(1), accessHash: bigInt(2) }),
    }),
  });
  const parsed = new BinaryReader(story.getBytes()).tgReadObject() as Api.StoryItem;
  expect(parsed.media).toBeInstanceOf(Api.MessageMediaVideoStream);
});

test('the client offers what the userbot calls', () => {
  const client = new TelegramClient(new StringSession(''), 1, 'hash', { connectionRetries: 1 });
  for (const method of ['start', 'destroy', 'invoke', 'getEntity', 'getInputEntity', 'downloadMedia', 'sendMessage', 'addEventHandler'] as const) {
    expect(typeof client[method]).toBe('function');
  }
  const filter = new Raw({ types: [Api.UpdateStory] });
  const update = new Api.UpdateStory({
    peer: new Api.PeerUser({ userId: bigInt(1) }), story: new Api.StoryItemDeleted({ id: 1 }),
  });
  expect(filter.build(update)).toBe(update);
});

test('the errors the bot looks for are still recognised', () => {
  const rpc = (errorCode: number, errorMessage: string) =>
    RPCMessageToError(
      new Api.RpcError({ errorCode, errorMessage }), new Api.updates.GetState(),
    ) as any;
  expect(isNoWorkersError(rpc(-500, 'No workers running'))).toBe(true);
  expect(isUsernameGoneError(rpc(400, 'USERNAME_INVALID'))).toBe(true);
  expect(rpc(400, 'PHONE_NOT_OCCUPIED').errorMessage).toBe('PHONE_NOT_OCCUPIED');
  expect(rpc(400, 'PREMIUM_ACCOUNT_REQUIRED').errorMessage).toBe('PREMIUM_ACCOUNT_REQUIRED');
  const flood = rpc(420, 'FLOOD_WAIT_33');
  expect(flood).toBeInstanceOf(FloodWaitError);
  expect(flood.seconds).toBe(33);
  for (const message of [
    'Not connected',
    'Disconnected from dc 2',
    'Cannot send upload.GetFile: sender for dc 2 is disconnected',
    'Cannot send requests while disconnected. Please connect first.',
    'Connection to dc 2 was lost',
  ]) {
    expect(isNotConnectedError(new Error(message))).toBe(true);
  }
  expect(isNotConnectedError(rpc(400, 'FILE_REFERENCE_EXPIRED'))).toBe(false);
});
