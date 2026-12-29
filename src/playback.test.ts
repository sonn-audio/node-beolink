import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer as createWeb } from 'node:http';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { test } from 'node:test';
import { Beolink } from './beolink.js';
import type { Clock } from './clock.js';
import { Connection } from './connection.js';
import type { Discovery } from './discovery.js';
import { parseFps, writeAgain, type FpsPacket } from './fps.js';
import type { Choice, Room } from './room.js';
import type { Source } from './source.js';
import { textOf } from './xml.js';

const ADDRESS = '127.0.0.1';
const LISTENERS = ['2797.1293039.11111111@products.bang-olufsen.com', '2797.1293039.22222222@products.bang-olufsen.com'];
const [FIRST, SECOND] = LISTENERS as [string, string];
const AHEAD = 5_000_000_000n;
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

/** Products that listen, as the BeoSound Shape does: they ask for the audio, and go when they are told to over their web interface. */
async function house({ asks = true, clock: known = true } = {}) {
  const packets: FpsPacket[] = [];
  const others: Buffer[] = [];
  const statuses: string[] = [];
  const open = new Set<Socket>();
  const links = new Map<string, Connection>();
  const deleted: string[] = [];
  let beats = 0;
  const audio = createSocket('udp4').bind(0, ADDRESS);
  await once(audio, 'listening');
  audio.on('message', (data) => {
    const packet = parseFps(data);
    if (packet) packets.push(packet);
    else others.push(data);
  });
  const peerAudio = audio.address().port;
  const beat = createServer((socket) => {
    open.add(socket);
    socket.on('data', (data) => (beats += data.length));
    socket.on('error', () => undefined);
    socket.on('close', () => open.delete(socket));
  }).listen(peerAudio, ADDRESS);
  await once(beat, 'listening');
  const xmpp = createServer((socket) => {
    const connection = new Connection(socket);
    connection.on('open', () => {
      links.set(connection.local!, connection);
      connection.start();
    });
    connection.on('request', ({ id, element }) => {
      connection.reply(id, `<${element} xmlns="beocore.player.1"><connected>1</connected></${element}>`);
      if (element !== 'ConnectRequest' || !asks) return;
      void (async () => {
        await connection.request('set', '<Connect xmlns="beocore.player.1"><sourceId>music</sourceId></Connect>');
        statuses.push(await connection.request('set', '<_notification-subscribe xmlns="beocore.notifications.1"></_notification-subscribe>'));
      })();
    });
  }).listen(0, ADDRESS);
  let playing = '1790.1179011.90000001@products.bang-olufsen.com';
  const web = createWeb((request, response) => {
    response.end(JSON.stringify({ activeSources: { primaryJid: playing } }));
    if (request.method !== 'DELETE') return;
    deleted.push(request.url!);
    for (const connection of links.values()) void connection.request('set', `<Disconnect xmlns="beocore.player.1"><connectionId>${connection.local}</connectionId></Disconnect>`);
  }).listen(0, ADDRESS);
  await Promise.all([once(web, 'listening'), once(xmpp, 'listening')]);
  const port = (xmpp.address() as AddressInfo).port;
  const discovery: Discovery = {
    start: async () => undefined,
    stop: async () => undefined,
    announce: () => undefined,
    withdraw: () => undefined,
    find: (jid) => (LISTENERS.includes(jid) ? { address: ADDRESS, port } : undefined),
    products: () => [],
    keeper: () => undefined,
  };
  const clock: Clock = {
    start: async () => undefined,
    stop: async () => undefined,
    state: null,
    toLocal: (ptp) => ptp - AHEAD,
    toPtp: (local) => (known ? local + AHEAD : null),
  };
  const beolink = new Beolink({ address: ADDRESS, ports: { xmpp: 0, audio: 0, peerAudio, peerWeb: (web.address() as AddressInfo).port }, discovery, clock });
  await beolink.start();
  const room = beolink.addRoom({ name: 'Keuken & hal', serial: '90000001' });
  const close = async () => {
    await beolink.stop();
    audio.close();
    beat.close();
    xmpp.close();
    web.closeAllConnections();
    web.close();
  };
  const again = (...sequences: number[]) => audio.send(writeAgain(sequences), beolink.ports.audio + 1, ADDRESS);
  return { beolink, room, again, packets, others, statuses, open, links, beats: () => beats, deleted, switchTo: (jid: string) => (playing = jid), close };
}

/** Counts up, so every frame can be told from the others. */
const pcm = (from: number, frames: number) => {
  const data = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) data.writeUInt32LE(from + i, i * 4);
  return data;
};

test('a product that is invited gets the audio, on time and whole, until it is let go', async () => {
  const { room, packets, others, statuses, open, links, beats, deleted, close } = await house();
  const playback = await room.play({ source: 'Radio <1>' });
  const events: string[] = [];
  playback.on('join', (jid) => events.push(`join ${jid}`));
  playback.on('leave', (jid) => events.push(`leave ${jid}`));
  await playback.invite(FIRST);
  assert.deepEqual(playback.members, [FIRST]);

  const start = process.hrtime.bigint() + 2_000_000_000n;
  const at = (frame: number) => start + BigInt(Math.round((frame / 44_100) * 1e9));
  // Pieces that do not fit the packets, with a moment that is a little off each time.
  for (let frame = 0; frame < 5000; frame += 500) playback.write(pcm(frame, 500), at(frame) + 300_000n * BigInt(frame % 3));
  await settle();
  assert.deepEqual(packets.map((p) => p.sequence), [0, 2, 3, 4]);
  assert.equal(others.length, 1);
  assert.deepEqual(Buffer.concat(packets.map((p) => p.pcm)), pcm(0, 4 * 1062));
  packets.forEach((p, i) => {
    assert.equal(p.presentationTime, at(i * 1062) + AHEAD);
    assert.equal(p.position, at(i * 1062) - start);
  });
  assert.equal(open.size, 1);
  assert.ok(beats() > 0);
  assert.match(statuses[0]!, /<friendlyName>Radio &lt;1&gt;<\/friendlyName>/);
  assert.ok(statuses[0]!.includes(`<item>${FIRST}</item>`));

  // A television does not come when it is invited: it asks who plays, and joins by itself.
  const ask = () => links.get(FIRST)!.request('set', '<Experiences xmlns="beocore.player.1"></Experiences>');
  const offer = await ask();
  assert.match(offer, /<name>Radio &lt;1&gt;<\/name>.*<item>NONE<\/item>.*<source>music<\/source><jid>1790\.1179011\.90000001@/);
  assert.ok(offer.includes(`<listener><item>${FIRST}</item>`));

  await playback.dismiss(FIRST);
  assert.deepEqual([playback.members, events], [[], [`join ${FIRST}`, `leave ${FIRST}`]]);
  assert.deepEqual(deleted, ['/BeoZone/Zone/ActiveSources/primaryExperience']);
  playback.write(pcm(5000, 1062), at(5000));
  await settle();
  assert.deepEqual([packets.length, open.size], [4, 0]);
  await playback.stop();
  assert.match(await ask(), /<list><\/list>/);
  await close();
});

test('audio that moves in time starts anew', async () => {
  const { room, packets, close } = await house();
  const playback = await room.play();
  await playback.invite(FIRST);
  const start = process.hrtime.bigint();
  playback.write(pcm(0, 1500), start);
  playback.write(pcm(9000, 1062), start + 4_000_000_000n);
  await settle();
  assert.deepEqual(packets.map((p) => p.presentationTime - start - AHEAD), [0n, 4_000_000_000n]);
  assert.equal(packets[1]!.pcm.readUInt32LE(0), 9000);
  await close();
});

test('products on one address share a stream, which lasts until the last one goes', async () => {
  const { room, packets, open, links, close } = await house();
  const playback = await room.play();
  await playback.invite(FIRST);
  await playback.invite(SECOND);
  playback.write(pcm(0, 1062), process.hrtime.bigint());
  await settle();
  assert.deepEqual([packets.length, open.size], [1, 1]);

  const left = once(playback, 'leave');
  await links.get(FIRST)!.request('set', '<Disconnect xmlns="beocore.player.1"></Disconnect>');
  assert.deepEqual(await left, [FIRST]);
  await settle();
  assert.deepEqual([playback.members, open.size], [[SECOND], 1]);

  // One that disappears without a word is gone too.
  const lost = once(playback, 'leave');
  links.get(SECOND)!.end();
  assert.deepEqual(await lost, [SECOND]);
  await settle();
  assert.equal(open.size, 0);
  await close();
});

test('an invitation fails when the clock is not known, or when the playback ends first', async () => {
  const blind = await house({ clock: false });
  await assert.rejects((await blind.room.play()).invite(FIRST), /clock/);
  await blind.close();

  const deaf = await house({ asks: false });
  const playback = await deaf.room.play();
  const invited = assert.rejects(playback.invite(FIRST), /stopped/);
  await settle();
  await playback.stop();
  await invited;
  await deaf.close();
});

test('a product that plays something else by now is not stopped', { timeout: 12_000 }, async () => {
  const { room, deleted, switchTo, close } = await house();
  const playback = await room.play();
  await playback.invite(FIRST);
  switchTo(FIRST);
  await playback.dismiss(FIRST);
  assert.deepEqual([deleted, playback.members], [[], []]);
  await close();
});

test('a room that only plays to others turns an invitation away, and plays on', async () => {
  const { beolink, room, links, switchTo, close } = await house();
  const sender = beolink.addRoom({ name: 'Hal', serial: '90000002' }, { listens: false });
  switchTo(sender.jid);
  assert.equal(beolink.addressOf(FIRST), ADDRESS);
  assert.equal(beolink.addressOf(room.jid), undefined);
  const playback = await sender.play();
  await playback.invite(FIRST);
  const invitation = `<ConnectRequest xmlns="beocore.player.1"><uniqueSourceId><source>radio</source><jid>${SECOND}</jid></uniqueSourceId></ConnectRequest>`;
  await assert.rejects(links.get(FIRST)!.request('set', invitation));
  assert.deepEqual(playback.members, [FIRST]);
  await playback.stop();
  await close();
});

test('the products hear what plays, once for a track, and how far it is, once for a second', async () => {
  const { room, links, statuses, close } = await house();
  const playback = await room.play();
  playback.nowPlaying({ title: 'Rock & roll', artist: 'A', duration: 200 }, 3.2);
  await playback.invite(FIRST);
  await settle();
  assert.match(statuses[0]!, /<type>NOW_PLAYING_STORED_MUSIC<.*<name>Rock &amp; roll<\/name><duration>200<.*<position>3<\/position><totalDuration>200</);
  const heard: string[] = [];
  links.get(FIRST)!.on('notification', (body) => heard.push(body));
  playback.nowPlaying({ title: 'Rock & roll', artist: 'A', duration: 200 }, 3.9);
  playback.nowPlaying({ title: 'Rock & roll', artist: 'A', duration: 200 }, 4);
  playback.nowPlaying({ title: 'News', image: 'http://x/y.png?a=1&b=2' }, 0);
  await settle();
  assert.deepEqual(heard.map((body) => /<type>([A-Z_]+)</.exec(body)![1]), ['PROGRESS_INFORMATION', 'NOW_PLAYING_STORED_MUSIC', 'PROGRESS_INFORMATION']);
  assert.match(heard[1]!, /<url>http:\/\/x\/y\.png\?a=1&amp;b=2<\/url><size>large<\/size><mediatype>image\/png</);
  // Without a duration a product would drop the track.
  assert.match(heard[1]!, /<duration>1</);
  assert.doesNotMatch(heard[2]!, /uration>/);
  assert.notEqual(/plid-\d+/.exec(heard[0]!)![0], /plid-\d+/.exec(heard[1]!)![0]);
  // A product with a queue hears where in it this is, once.
  heard.length = 0;
  const places = new Map([[FIRST, 'plid-180'], [SECOND, 'plid-7']]);
  for (let i = 0; i < 2; i++) playback.nowPlaying({ title: 'News', image: 'http://x/y.png?a=1&b=2' }, 0, places);
  await settle();
  assert.deepEqual(heard.map((body) => /plid-\d+/.exec(body)![0]), ['plid-180', 'plid-180']);
  await close();
});

const SOURCES: Source[] = [
  { id: 'deck', name: 'Turntable', kind: 'linein' },
  { id: 'stations', name: 'Our radio', kind: 'radio' },
];

/** A product that chooses a source by itself. */
async function borrower(beolink: Beolink, room: Room, jid: string) {
  const socket = connect(beolink.ports.xmpp, ADDRESS);
  await once(socket, 'connect');
  const connection = new Connection(socket, { local: jid, remote: room.jid });
  const heard: string[] = [];
  connection.on('notification', (body) => heard.push(body));
  connection.start();
  return {
    connection,
    heard,
    choose: (key: string) => connection.request('set', `<Connect xmlns="beocore.player.1"><sourceId>${key}</sourceId><uniqueSourceId><source>${key}</source><jid>${room.jid}</jid></uniqueSourceId></Connect>`),
    status: () => connection.request('set', '<_notification-subscribe xmlns="beocore.notifications.1"></_notification-subscribe>'),
    press: (code: number) => connection.notify(`<Forward xmlns="beocore.tunnel.1"><data>${Buffer.from([0, 0, 0, 0, code, 0, 0, 0, 0, 0, 0, 0, 0]).toString('base64')}</data></Forward>`),
  };
}

test('a product chooses a source, and another one within the same session, over the stream it has', async () => {
  const { beolink, packets, open, close } = await house();
  const room = beolink.addRoom({ name: 'Sonn', serial: '90000003' }, { listens: false, sources: SOURCES });
  const product = await borrower(beolink, room, FIRST);
  const chosen: string[] = [];
  const commands: string[] = [];
  const playbacks = [] as ReturnType<Choice['play']>[];
  room.on('choose', (choice) => {
    chosen.push(`${choice.jid === FIRST} ${choice.source.id} ${choice.playing.length}`);
    const playback = choice.play();
    playback.on('command', (command) => commands.push(`${choice.source.id} ${command}`));
    playbacks.push(playback);
  });
  assert.equal(textOf(await product.choose('linein-deck'), 'connectionId'), FIRST);
  assert.match(await product.status(), /<primary>linein-deck:1790.*<friendlyName>Turntable<.*<type>A\.AUX<.*<state>play</);
  playbacks[0]!.write(pcm(0, 1062), process.hrtime.bigint());
  await settle();
  // The same once more is no other choice.
  await product.choose('linein-deck');
  assert.equal(chosen.length, 1);

  await product.choose('beoradio');
  assert.deepEqual([chosen, playbacks.map(({ members }) => members)], [['true deck 0', 'true stations 0'], [[], [FIRST]]]);
  await playbacks[0]!.stop();
  playbacks[1]!.nowPlaying({ station: 'Radio 4 & more', live: 'Bach', image: 'http://x/y.png' }, 5);
  playbacks[1]!.write(pcm(0, 1062), process.hrtime.bigint());
  await settle();
  assert.deepEqual([packets.map(({ sequence }) => sequence), open.size], [[0, 2], 1]);
  assert.ok(product.heard.some((body) => /SOURCE_EXPERIENCE_CHANGED.*<id>beoradio:.*Our radio/.test(body)));
  assert.match(await product.status(), /<type>NOW_PLAYING_NET_RADIO<.*<name>Radio 4 &amp; more<.*<url>http:\/\/x\/y\.png<.*<liveDescription>Bach<.*<position>5</);

  for (const code of [0x1e, 0x7e, 0x1f, 0x7e, 0x36, 0x35, 0x01]) product.press(code);
  await settle();
  assert.deepEqual(commands, ['stations next', 'stations previous', 'stations pause', 'stations play']);
  product.heard.length = 0;
  playbacks[1]!.setPaused(true);
  playbacks[1]!.setPaused(true);
  await settle();
  assert.deepEqual(product.heard.map((body) => [textOf(body, 'type'), textOf(body, 'state')]), [['PROGRESS_INFORMATION', 'pause'], ['SOURCE_EXPERIENCE_CHANGED', 'pause']]);

  const left = once(playbacks[1]!, 'leave');
  await product.connection.request('set', '<Disconnect xmlns="beocore.player.1"></Disconnect>');
  await left;
  await settle();
  assert.equal(open.size, 0);
  await close();
});

test('two products each play a source of the same room, or play along with each other', async () => {
  const { beolink, close } = await house();
  const room = beolink.addRoom({ name: 'Sonn', serial: '90000003' }, { listens: false, sources: SOURCES });
  const [first, second] = [await borrower(beolink, room, FIRST), await borrower(beolink, room, SECOND)];
  room.on('choose', ({ play, playing, source }) => play(source.kind === 'linein' ? playing[0] : undefined));
  await first.choose('beoradio');
  await second.choose('beoradio');
  // Each is told of its own alone.
  for (const [one, other] of [[first, SECOND], [second, FIRST]] as const) assert.ok(!(await one.status()).includes(other));
  await first.choose('linein-deck');
  await second.choose('linein-deck');
  for (const one of [first, second]) assert.ok((await one.status()).includes(`<listener><item>${FIRST}</item><item>${SECOND}</item>`));
  // What plays is there to join, each thing by itself.
  const offers = await first.connection.request('set', '<Experiences xmlns="beocore.player.1"></Experiences>');
  assert.match(offers, /<source>linein-deck<\/source>/);
  first.connection.end();
  second.connection.end();
  await settle();
  await close();
});

test('a choice no one takes is refused, and so is a source the room does not have', { timeout: 12_000 }, async () => {
  const { beolink, close } = await house();
  const room = beolink.addRoom({ name: 'Sonn', serial: '90000003' }, { listens: false, sources: SOURCES });
  const product = await borrower(beolink, room, FIRST);
  await assert.rejects(product.choose('linein-deck'));
  const choices: Choice[] = [];
  room.on('choose', (choice) => choices.push(choice));
  await assert.rejects(product.choose('music'));
  assert.equal(choices.length, 0);
  // Two in a row: only the last one still counts.
  const early = assert.rejects(product.choose('linein-deck'));
  const late = product.choose('beoradio');
  await early;
  assert.throws(() => choices[0]!.play(), /no longer waits/);
  choices[1]!.play();
  await late;
  // Other sources do nothing to what plays.
  room.setSources([{ id: 'tape', name: 'Tape', kind: 'linein' }]);
  const tape = assert.rejects(product.choose('linein-tape'));
  await settle();
  assert.equal(choices.pop()!.source.name, 'Tape');
  room.setSources(SOURCES);
  assert.match(await product.status(), /<primary>beoradio:/);
  const silent = assert.rejects(product.choose('linein-deck'));
  await settle();
  // It keeps what it had until something else starts.
  assert.match(await product.status(), /<primary>beoradio:/);
  await silent;
  await tape;
  product.connection.end();
  await settle();
  await close();
});

test('a product that missed packets gets them again, as they were', async () => {
  const { room, again, packets, others, close } = await house();
  const playback = await room.play();
  await playback.invite(FIRST);
  playback.write(pcm(0, 4 * 1062), process.hrtime.bigint() + 2_000_000_000n);
  await settle();
  const [, second, third] = packets.splice(0);
  again(3, 2, 2, 1, 900);
  await settle();
  assert.deepEqual([packets, others.length], [[third, second], 2]);
  await playback.stop();
  packets.length = 0;
  again(2);
  await settle();
  assert.equal(packets.length, 0);
  await close();
});
