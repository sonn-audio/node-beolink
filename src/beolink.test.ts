import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Beolink } from './beolink.js';
import type { Clock } from './clock.js';
import { Connection } from './connection.js';
import type { Discovery } from './discovery.js';
import { parseAgain } from './fps.js';
import type { AudioChunk, Room } from './room.js';
import type { Source } from './source.js';
import { textOf } from './xml.js';

const ADDRESS = '127.0.0.1';
const LEADER = '3051.1293042.11111111@products.bang-olufsen.com';
const KEEPER = '7031.1860665.22222222@products.bang-olufsen.com';

/** The products of a house, as far as a room meets them: one that plays and one that keeps the configuration. */
async function house() {
  const known = new Map<string, string>();
  const gone = new Map<string, number>();
  const writes: string[] = [];
  const closed: string[] = [];
  const keeper = createServer((socket) => {
    const connection = new Connection(socket);
    connection.on('open', () => connection.start());
    connection.on('request', ({ id, element, body }) => {
      if (element === 'Disconnect') {
        closed.push(textOf(body, 'connectionId')!);
        connection.reply(id, '<Disconnect/>');
        return;
      }
      if (element === '_notification-unsubscribe') {
        closed.push(element);
        connection.reply(id, '<_notification-unsubscribe/>');
        return;
      }
      if (element === '_notification-subscribe') {
        const entries = [...known.values()].join('');
        const deleted = [...gone].map(([jid, revision]) => `<item name="${jid.replaceAll('.', '%2E')}"><data>${revision}</data></item>`).join('');
        connection.reply(
          id,
          `<_notification-subscribe xmlns="beocore.configuration.1"><Subscribe><config><item name="Devices#1">${entries}</item><item name="System#1"><item name="Locale#1"><data>nl</data><item name="_revision"><data>41</data></item></item></item></config><deleted><item name="Devices#1">${deleted}</item></deleted><version>1</version></Subscribe></_notification-subscribe>`,
        );
        return;
      }
      const jid = /name="([^"]*@[^"]*)"/.exec(body)![1]!.replaceAll('%2E', '.');
      const revision = Number(/_revision"><data>(\d+)/.exec(body)![1]);
      writes.push(`${element} ${jid.split('.')[2]!.split('@')[0]} ${revision}`);
      if (element === 'Insert') known.set(jid, /<item name="Devices#1">(.*)<\/item><\/config>/s.exec(body)![1]!);
      else {
        known.delete(jid);
        gone.set(jid, revision);
      }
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
    products: () => [KEEPER],
    keeper: () => KEEPER,
  };
  // The products are five seconds ahead of us.
  const clock: Clock = { start: async () => undefined, stop: async () => undefined, state: null, toLocal: (ptp) => ptp - 5_000_000_000n, toPtp: (local) => local + 5_000_000_000n };
  const missed = createSocket('udp4').bind(0, ADDRESS);
  await once(missed, 'listening');
  const beolink = new Beolink({ address: ADDRESS, ports: { xmpp: 0, audio: 0, peerAudio: missed.address().port - 1 }, discovery, clock });
  await beolink.start();

  /** Invites a room and plays to it, as the BeoSound Core does. */
  // What comes twice has the same moment.
  const begin = process.hrtime.bigint();
  const play = async (jid: string, level: number, sampleRate = 44_100) => {
    const socket = connect(beolink.ports.xmpp, ADDRESS);
    await once(socket, 'connect');
    const connection = new Connection(socket, { local: LEADER, remote: jid });
    const audio = createSocket('udp4');
    let sequence = 0;
    const send = (early = 2_000_000_000n, lost = 0) => {
      sequence += lost;
      const packet = Buffer.alloc(32 + 4248);
      packet.writeUInt16BE(0x1234, 0);
      packet.writeUInt16BE(sequence++, 2);
      packet.writeUInt32BE(0x00011100, 4);
      packet.writeBigUInt64BE(begin + BigInt(Math.round((sequence * 1062e9) / sampleRate)) + 5_000_000_000n + early, 8);
      for (let i = 32; i < packet.length; i += 2) packet.writeInt16LE(level, i);
      audio.send(packet, beolink.ports.audio, ADDRESS);
    };
    const asked: string[] = [];
    const labels: string[] = [];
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
      labels.push(textOf(body, 'contentProtectionInfo')!.match(/(?<=<Scheme>)\w+/g)!.join());
      assert.equal(textOf(body, 'connectionInfo')?.startsWith('FPS://BLC-'), true);
    });
    connection.start();
    const invite = () => connection.request('set', `<ConnectRequest xmlns="beocore.player.1"><uniqueSourceId><source>beoradio</source><jid>${LEADER}</jid></uniqueSourceId></ConnectRequest>`);
    return { connection, invite, send, missed, asked, labels, close: () => { audio.close(); connection.end(); } };
  };
  return { beolink, play, writes, closed, close: async () => { await beolink.stop(); keeper.close(); missed.close(); } };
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

  await room.register();
  leader.invite();
  const [session] = await once(room, 'session');
  assert.deepEqual(session, { leader: LEADER, address: ADDRESS, source: 'beoradio' });
  leader.send();
  while (heard.length < 2) await once(room, 'audio');
  assert.deepEqual(heard.map((c) => [c.sequence, c.missing, c.pcm.length]), [[1, 0, 4248], [2, 0, 4248]]);
  const early = Number(heard[1]!.playAt! - process.hrtime.bigint()) / 1e6;
  assert.ok(early > 1500 && early <= 2050, `${early} ms early`);
  assert.equal(textOf(await leader.connection.request('set', '<GetVolume xmlns="beocore.product.1"/>'), 'volume'), '23');
  assert.equal(textOf(await leader.connection.request('set', '<GetVolumeMuted xmlns="beocore.product.1"/>'), 'muted'), '1');

  const ended = once(room, 'end');
  await leader.connection.request('set', `<Disconnect xmlns="beocore.player.1"><connectionId>${room.jid}</connectionId></Disconnect>`);
  await ended;

  await room.unregister();
  leader.invite();
  await once(room, 'refused');
  leader.close();
  await close();
});

test('a room with a signal gives no audio while nothing sounds', async () => {
  const { beolink, play, close } = await house();
  const room = beolink.addRoom({ name: 'Woonkamer', serial: '90000001' });
  room.signal = { thresholdDb: -45, holdMs: 100 };
  const leader = await play(room.jid, 100);
  let heard = 0;
  room.on('audio', () => heard++);
  await room.register();
  leader.invite();
  await once(room, 'session');
  leader.send();
  const [present] = await once(room, 'signal');
  assert.deepEqual([present, heard], [false, 0]);
  leader.close();
  await close();
});

test('two rooms on one address share what the leader sends, and one can go on without the other', async () => {
  const { beolink, play, close } = await house();
  const rooms = ['90000001', '90000002'].map((serial) => beolink.addRoom({ name: serial, serial }));
  const leaders = [];
  for (const room of rooms) {
    await room.register();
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
  // The first waits for the second.
  assert.deepEqual(heard, [[1, 2, 3, 4], [1, 2, 3, 4]]);

  await rooms[0]!.leave();
  assert.deepEqual([leaders[0]!.asked.slice(-2), rooms[0]!.session, rooms[1]!.session?.source], [['Disconnect', '_notification-unsubscribe'], null, 'beoradio']);
  await settle();
  // The leader stopped for both, so the one that stays asked again. The imitation answers that with a packet.
  assert.deepEqual(leaders[1]!.asked.filter((element) => /onnect$/.test(element)), ['Connect', 'Disconnect', 'Connect']);
  leaders[1]!.send();
  await settle();
  assert.deepEqual(heard, [[1, 2, 3, 4], [1, 2, 3, 4, 5, 6, 7]]);
  for (const leader of leaders) leader.close();
  await close();
});

test('a leader that goes away ends the session', async () => {
  const { beolink, play, close } = await house();
  const room = beolink.addRoom({ name: 'Keuken', serial: '90000003' });
  await room.register();
  const leader = await play(room.jid, 1);
  leader.invite();
  await once(room, 'session');
  const ended = once(room, 'end');
  leader.close();
  await ended;
  assert.equal(room.session, null);
  await close();
});

test('a packet that goes missing at the start does not make it another rate', async () => {
  const { beolink, play, close } = await house();
  const room = beolink.addRoom({ name: 'Zolder', serial: '90000008' });
  await room.register();
  const leader = await play(room.jid, 100, 48_000);
  const heard: AudioChunk[] = [];
  room.on('audio', (chunk) => heard.push(chunk));
  leader.invite();
  await once(room, 'session');
  leader.send(undefined, 2);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(heard.length, 0);
  leader.send();
  while (heard.length < 3) await once(room, 'audio');
  assert.deepEqual(heard.map(({ missing, sampleRate }) => [missing, sampleRate]), [[0, 48_000], [2, 48_000], [0, 48_000]]);
  leader.close();
  await close();
});

test('a room the leader no longer names was taken out, unless it names another of ours', async () => {
  const { beolink, play, close } = await house();
  const [room, other] = ['90000003', '90000004'].map((serial) => beolink.addRoom({ name: serial, serial })) as [Room, Room];
  await room.register();
  const leader = await play(room.jid, 1);
  leader.invite();
  await once(room, 'session');
  const ends: unknown[] = [];
  room.on('end', (end) => ends.push(end));
  const names = async (...jids: string[]) => {
    const listener = [...jids, LEADER].map((jid) => `<item>${jid}</item>`).join('');
    leader.connection.notify(`<_notification><NOTIFICATION><type>SOURCE_EXPERIENCE_CHANGED</type><data><primaryExperience><source><product><jid>${LEADER}</jid></product></source><listener>${listener}</listener></primaryExperience></data></NOTIFICATION></_notification>`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  await names(); // from before we came
  await names(room.jid);
  await names(other.jid);
  assert.deepEqual(ends, []);
  await names();
  assert.deepEqual([ends, room.session], [[{ dismissed: true }], null]);
  leader.close();
  await close();
});

test('registering reads the revision, writes once, and follows a new name', async () => {
  const { beolink, writes, close } = await house();
  const first = beolink.addRoom({ name: 'Hal & trap', serial: '90000001' });
  const second = beolink.addRoom({ name: 'Zolder', serial: '90000002' });
  assert.deepEqual([await first.register(), await first.register()], [true, false]);
  await second.register();
  await second.unregister();
  await second.unregister();
  assert.deepEqual(writes.splice(0), ['Insert 90000001 42', 'Insert 90000002 43', 'Erase 90000002 43']);

  await beolink.removeRoom(first);
  await beolink.addRoom({ name: 'Overloop', serial: '90000001' }).register();
  // 43 belonged to a room that is gone, and is still taken.
  assert.deepEqual(writes, ['Erase 90000001 42', 'Insert 90000001 44']);
  await close();
});

test('registering writes again when the sources are others, and only then', async () => {
  const { beolink, writes, close } = await house();
  const line = { id: 'a', name: 'Turntable', kind: 'linein' } as const;
  const radio = { id: 'b', name: 'Radio', kind: 'radio' } as const;
  const offer = async (...sources: Source[]) => {
    const room = beolink.addRoom({ name: 'Sonn', serial: '90000008' }, { listens: false, sources });
    await room.register();
    await beolink.removeRoom(room);
    return writes.splice(0).length;
  };
  assert.deepEqual([await offer(line, radio), await offer(line, radio), await offer(line), await offer({ ...line, name: 'Tape' }), await offer(line, radio), await offer(radio, line)], [1, 0, 2, 2, 2, 2]);
  await close();
});

test('what a crash left open at a product is closed once, before anything else', async () => {
  const { beolink, writes, closed, close } = await house();
  const room = beolink.addRoom({ name: 'Zolder', serial: '90000004' });
  assert.deepEqual(closed, []);
  await room.register();
  assert.deepEqual([closed, writes.length], [[room.jid, '_notification-unsubscribe'], 1]);
  await room.register();
  await beolink.removeRoom(room);
  assert.equal(closed.length, 2);
  await close();
});

test('a product that called us is asked on its own connection', async () => {
  const { beolink, close } = await house();
  const room = beolink.addRoom({ name: 'Zolder', serial: '90000005' });
  const socket = connect(beolink.ports.xmpp, ADDRESS);
  await once(socket, 'connect');
  const keeper = new Connection(socket, { local: KEEPER, remote: room.jid });
  const asked: string[] = [];
  keeper.on('request', ({ id, element }) => {
    asked.push(element);
    keeper.reply(id, `<${element}/>`);
  });
  keeper.start();
  await keeper.request('set', '<GetVolume xmlns="beocore.product.1"/>');
  await beolink.removeRoom(room);
  assert.deepEqual(asked, ['Disconnect', '_notification-unsubscribe']);
  assert.equal(socket.destroyed, false);
  keeper.end();
  await close();
});

test('a stream opened to the domain finds its room with the first question', { timeout: 6000 }, async () => {
  const { beolink, close } = await house();
  const room = beolink.addRoom({ name: 'Woonkamer', serial: '90000001' });
  beolink.addRoom({ name: 'Keuken', serial: '90000002' });
  const open = async (to: string) => {
    const socket = connect(beolink.ports.xmpp, ADDRESS);
    await once(socket, 'connect');
    let got = '';
    socket.on('data', (data) => (got += data));
    socket.write(`<stream:stream to="products.bang-olufsen.com" from="${LEADER}" xmlns="jabber:client" xmlns:stream="http://etherx.jabber.org/streams" version="1.0">`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(socket.destroyed, false);
    assert.equal(got, '');
    socket.write(`<iq id="7" to="${to}" from="${LEADER}" type="set"><ConnectRequest xmlns="beocore.player.1"><uniqueSourceId><source>CD</source><jid>${LEADER}</jid></uniqueSourceId></ConnectRequest></iq>`);
    return { socket, got: () => got };
  };

  const { socket, got } = await open(room.jid);
  while (!got().includes('<connected>1</connected>')) await once(socket, 'data');
  assert.ok(got().startsWith('<stream:stream'));
  assert.ok(got().includes(`from="${room.jid}"`));
  socket.destroy();

  const stranger = await open('3051.1293042.90000099@products.bang-olufsen.com');
  await once(stranger.socket, 'close');
  assert.equal(stranger.got(), '');
  await close();
});

test('an answer counts on whichever connection with the product it comes in', { timeout: 6000 }, async () => {
  const { beolink, close } = await house();
  const room = beolink.addRoom({ name: 'Zolder', serial: '90000006' });
  const open = async () => {
    const socket = connect(beolink.ports.xmpp, ADDRESS);
    await once(socket, 'connect');
    const connection = new Connection(socket, { local: KEEPER, remote: room.jid });
    connection.start();
    await connection.request('set', '<GetVolume xmlns="beocore.product.1"/>');
    return connection;
  };
  const [first, second] = [await open(), await open()];
  const asked: string[] = [];
  first.on('request', ({ id, element }) => {
    asked.push(element);
    second.reply(id, `<${element}/>`);
  });
  await beolink.removeRoom(room);
  assert.deepEqual(asked, ['Disconnect', '_notification-unsubscribe']);
  first.end();
  second.end();
  await close();
});

test('a room listens along without being invited, and says so when it is refused', async () => {
  const { beolink, play, close } = await house();
  const room = beolink.addRoom({ name: 'Zolder', serial: '90000007' }, { listens: false });
  const leader = await play(room.jid, 100, 48_000);
  await leader.connection.request('set', '<GetVolume xmlns="beocore.product.1"/>');
  await assert.rejects(room.listen(LEADER, 'beoradio'), /not found in config/);
  await room.register();
  const heard: AudioChunk[] = [];
  room.on('audio', (chunk) => heard.push(chunk));
  assert.deepEqual(await room.listen(LEADER, 'beoradio'), { leader: LEADER, address: ADDRESS, source: 'beoradio' });
  leader.send();
  while (heard.length < 2) await once(room, 'audio');
  assert.deepEqual(heard.map(({ sampleRate }) => sampleRate), [48_000, 48_000]);
  // The line input is taken with its label. What comes from a service is not.
  await room.listen(LEADER, 'linein');
  await room.listen(LEADER, 'spotify');
  assert.deepEqual(leader.labels, ['NONE,DECIMATE', 'NONE,DECIMATE,PROPRIETARY', 'NONE,DECIMATE']);
  await room.leave();
  assert.deepEqual([room.session, leader.asked.slice(-2)], [null, ['Disconnect', '_notification-unsubscribe']]);
  leader.close();
  await close();
});

test('a room asks the leader for a packet that went missing', async () => {
  const { beolink, play, close } = await house();
  const room = beolink.addRoom({ name: 'Zolder', serial: '90000009' });
  await room.register();
  const leader = await play(room.jid, 100);
  const heard: number[][] = [];
  room.on('audio', ({ sequence, missing }) => heard.push([sequence, missing]));
  leader.invite();
  await once(room, 'session');
  leader.send();
  leader.send(undefined, 1);
  const [request] = await once(leader.missed, 'message');
  assert.deepEqual(parseAgain(request), [3]);
  leader.send(undefined, -2);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(heard, [[1, 0], [2, 0], [3, 0], [4, 0]]);
  leader.close();
  await close();
});

test('a leader that pauses sends its audio on, and the room keeps it to itself', async () => {
  const { beolink, play, close } = await house();
  const room = beolink.addRoom({ name: 'Zolder', serial: '90000009' });
  await room.register();
  const leader = await play(room.jid, 100);
  const events: unknown[] = [];
  room.on('audio', ({ sequence }) => events.push(sequence));
  room.on('paused', (paused) => events.push(paused));
  leader.invite();
  await once(room, 'session');
  leader.send();
  const tell = async (type: string, data: string) => {
    leader.connection.notify(`<_notification><NOTIFICATION><type>${type}</type><kind>playing</kind><data>${data}</data></NOTIFICATION></_notification>`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    leader.send();
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const experience = (source: string) => `<primaryExperience><source><id>${source}:${LEADER}</id></source><state>play</state></primaryExperience>`;
  await tell('PROGRESS_INFORMATION', '<state>play</state><position>4</position>');
  await tell('PROGRESS_INFORMATION', '<state>pause</state><position>5</position>');
  await tell('PROGRESS_INFORMATION', '<state>pause</state><position>6</position>');
  await tell('SOURCE_EXPERIENCE_CHANGED', experience('beoradio'));
  await tell('PROGRESS_INFORMATION', '<state>play</state><position>7</position>');
  await tell('PROGRESS_INFORMATION', '<state>pause</state><position>8</position>');
  await tell('SOURCE_EXPERIENCE_CHANGED', experience('linein'));
  assert.deepEqual(events, [1, 2, 3, true, false, 7, true, false, 9]);
  leader.close();
  await close();
});
