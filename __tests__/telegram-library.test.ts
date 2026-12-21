/**
 * Runs the real Telegram library, which the other suites mock or only use for
 * its types, to check the parts the bot relies on.
 */
import bigInt from 'big-integer';
import { Api, TelegramClient } from 'teleproto';
import { Raw } from 'teleproto/events';
import { StringSession } from 'teleproto/sessions';
import { BinaryReader } from 'teleproto/extensions';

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
