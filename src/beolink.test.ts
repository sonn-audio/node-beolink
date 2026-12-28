import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Beolink } from './beolink.js';
import type { Clock } from './clock.js';
import { Connection } from './connection.js';
import type { Discovery } from './discovery.js';
import type { AudioChunk } from './room.js';
import { textOf } from './xml.js';

const ADDRESS = '127.0.0.1';
const LEADER = '3051.1293042.11111111@products.bang-olufsen.com';
const KEEPER = '7031.1860665.22222222@products.bang-olufsen.com';

/** The products of a house, as far as a room meets them: one that plays and one that keeps the configuration. */
async function house() {
  const known = new Set<string>();
  const keeper = createServer((socket) => {
    const connection = new Connection(socket);
    connection.on('open', () => connection.start());
    connection.on('request', ({ id, element, body }) => {
      const jid = /name="([^"]*@[^"]*)"/.exec(body)![1]!.replaceAll('%2E', '.');
      if (element === 'Insert') known.add(jid);
      else known.delete(jid);
      connection.reply(id, `<${element} xmlns="beocore.configuration.1"><accepted>1</accepted></${element}>`);
    });
  }).listen(0, ADDRESS);
  await once(keeper, 'listening');
  const place = { address: ADDRESS, port: (keeper.address() as AddressInfo).port };
  const discovery: Discovery = {
    start: async () => undefined,
    stop: async () => undefined,
    announce: () => undefined,
    withdraw: () => undefined,
    find: (jid) => (jid === KEEPER ? place : undefined),
    keeper: () => KEEPER,
  };
  // The products are five seconds ahead of us.
  const clock: Clock = { start: async () => undefined, stop: async () => undefined, state: null, toLocal: (ptp) => ptp - 5_000_000_000n };
  const beolink = new Beolink({ address: ADDRESS, ports: { xmpp: 0, audio: 0 }, discovery, clock });
  await beolink.start();

  /** Invites a room and plays to it, as the BeoSound Core does. */
  const play = async (jid: string, level: number) => {
    const socket = connect(beolink.ports.xmpp, ADDRESS);
    await once(socket, 'connect');
    const connection = new Connection(socket, { local: LEADER, remote: jid });
    const audio = createSocket('udp4');
    let sequence = 0;
    const send = (early = 2_000_000_000n) => {
      const packet = Buffer.alloc(32 + 4248);
      packet.writeUInt16BE(0x1234, 0);
      packet.writeUInt16BE(sequence++, 2);
      packet.writeUInt32BE(0x00011100, 4);
      packet.writeBigUInt64BE(process.hrtime.bigint() + 5_000_000_000n + early, 8);
      for (let i = 32; i < packet.length; i += 2) packet.writeInt16LE(level, i);
      audio.send(packet, beolink.ports.audio, ADDRESS);
    };
    const asked: string[] = [];
    connection.on('request', ({ id, element, body }) => {
      asked.push(element);
      if (element !== 'Connect') return connection.reply(id, `<${element}/>`);
      if (!known.has(jid)) {
        // A refusal is an error with a text, which `refuse` does not write.
        socket.write(`<iq id="${id}" to="${jid}" from="${LEADER}" type="error"><error type="cancel"><text>Connect failed, error=Device not found in config</text></error></iq>`);
        return;
      }
      send(-30_000_000_000n); // left over from before
      send(); // audio can be ahead of the answer
      setTimeout(() => connection.reply(id, `<Connect xmlns="beocore.player.1"><connectionId>${jid}</connectionId></Connect>`), 20);
      assert.equal(textOf(body, 'connectionInfo')?.startsWith('FPS://BLC-'), true);
    });
    connection.start();
    const invite = () => connection.request('set', `<ConnectRequest xmlns="beocore.player.1"><uniqueSourceId><source>beoradio</source><jid>${LEADER}</jid></uniqueSourceId></ConnectRequest>`);
    return { connection, invite, send, asked, close: () => { audio.close(); connection.end(); } };
  };
  return { beolink, play, known, close: async () => { await beolink.stop(); keeper.close(); } };
}

test('a room is refused until it is registered, then gets the audio, and is refused again after', async () => {
  const { beolink, play, close } = await house();
  const room = beolink.addRoom({ name: 'Woonkamer', serial: '90000001' });
  room.volume = { level: 23, muted: true };
  const leader = await play(room.jid, 100);
  const heard: AudioChunk[] = [];
  room.on('audio', (chunk) => heard.push(chunk));

  leader.invite();
  const [refusal] = await once(room, 'refused');
  assert.match(refusal.message, /not found in config/);
  assert.equal(room.session, null);

  await room.register(1);
  leader.invite();
  const [session] = await once(room, 'session');
  assert.deepEqual(session, { leader: LEADER, address: ADDRESS, source: 'beoradio' });
  leader.send();
  while (heard.length < 2) await once(room, 'audio');
  assert.deepEqual(heard.map((c) => [c.sequence, c.missing, c.pcm.length]), [[1, 0, 4248], [2, 0, 4248]]);
  const early = Number(heard[1]!.playAt! - process.hrtime.bigint()) / 1e6;
  assert.ok(early > 1500 && early <= 2000, `${early} ms early`);
  assert.equal(textOf(await leader.connection.request('set', '<GetVolume xmlns="beocore.product.1"/>'), 'volume'), '23');
  assert.equal(textOf(await leader.connection.request('set', '<GetVolumeMuted xmlns="beocore.product.1"/>'), 'muted'), '1');

  const ended = once(room, 'end');
  await leader.connection.request('set', `<Disconnect xmlns="beocore.player.1"><connectionId>${room.jid}</connectionId></Disconnect>`);
  await ended;

  await room.unregister(1);
  leader.invite();
  await once(room, 'refused');
  leader.close();
  await close();
});

test('two rooms on one address share what the leader sends, and one can go on without the other', async () => {
  const { beolink, play, close } = await house();
  const rooms = ['90000001', '90000002'].map((serial) => beolink.addRoom({ name: serial, serial }));
  const leaders = [];
  for (const room of rooms) {
    await room.register(1);
    const leader = await play(room.jid, 100);
    leaders.push(leader);
    const started = once(room, 'session');
    leader.invite();
    await started;
  }
  const heard = rooms.map(() => [] as number[]);
  rooms.forEach((room, i) => room.on('audio', ({ sequence }) => heard[i]!.push(sequence)));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  // The real one uses a single stream; here both connections count on from the same number, so all comes double.
  for (let i = 0; i < 3; i++) for (const leader of leaders) leader.send();
  await settle();
  assert.deepEqual(heard, [[2, 3, 4], [2, 3, 4]]);

  await rooms[0]!.leave();
  assert.deepEqual([leaders[0]!.asked.at(-1), rooms[0]!.session, rooms[1]!.session?.source], ['Disconnect', null, 'beoradio']);
  leaders[1]!.send();
  await settle();
  assert.deepEqual(heard, [[2, 3, 4], [2, 3, 4, 5]]);
  for (const leader of leaders) leader.close();
  await close();
});

test('a leader that goes away ends the session', async () => {
  const { beolink, play, close } = await house();
  const room = beolink.addRoom({ name: 'Keuken', serial: '90000003' });
  await room.register(1);
  const leader = await play(room.jid, 1);
  leader.invite();
  await once(room, 'session');
  const ended = once(room, 'end');
  leader.close();
  await ended;
  assert.equal(room.session, null);
  await close();
});
