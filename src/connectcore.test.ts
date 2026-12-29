import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocket } from 'ws';
import type { AppLeader } from './appproduct.js';
import { ConnectCore, type ConnectCoreOptions } from './connectcore.js';
import type { Service } from './discovery.js';

const SHAPE = '2797.1293039.90000050@products.bang-olufsen.com';
const M3 = '2790.1200298.90000051@products.bang-olufsen.com';

const free = async (): Promise<number> => {
  const { createServer } = await import('node:net');
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
};

type Json = Record<string, any>;

async function core(t: { after(fn: () => unknown): void }, more: Partial<ConnectCoreOptions> = {}) {
  const known = new Map<string, Service>();
  const publisher = {
    start: async () => undefined,
    publish: (service: Service) => void known.set(service.type, service),
    unpublish: (service: Service) => void known.delete(service.type),
  };
  const [port, apiPort, newsPort] = [await free(), await free(), await free()];
  const product = new ConnectCore({
    standbyMs: 30,
    name: 'Woonkamer',
    serial: '90000001',
    address: '127.0.0.1',
    port,
    apiPort,
    newsPort,
    publisher,
    sources: [{ id: 'bs9000', name: 'BeoSound 9000', discs: true }, { id: 'turntable', name: 'Platenspeler' }],
    ...more,
  });
  await product.start();
  t.after(() => product.stop());
  const api = `http://127.0.0.1:${apiPort}/api/v1`;
  const get = async (path: string): Promise<Json> => (await fetch(`${api}/${path}`)).json() as Promise<Json>;
  const send = async (method: string, path: string, body?: object): Promise<number> => (await fetch(`${api}/${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) })).status;
  return { product, known, port, apiPort, newsPort, api, get, send };
}

async function listen(t: { after(fn: () => unknown): void }, port: number) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  t.after(() => socket.terminate());
  const news: { eventType: string; eventData: Json }[] = [];
  socket.on('message', (data) => news.push(JSON.parse(String(data))));
  await once(socket, 'open');
  const heard = async (count: number) => {
    for (let i = 0; news.length < count && i < 100; i++) await wait(10);
    return news.splice(0);
  };
  return { heard, news };
}

test('the app finds a Beoconnect Core, on the port that was announced for the older part', async (t) => {
  const { product, known, port, apiPort, get } = await core(t);
  assert.equal(product.jid, '3058.1454530.90000001@products.bang-olufsen.com');
  assert.equal(known.get('_beoremote._tcp')!.port, port);
  assert.equal(known.get('_beoremote._tcp')!.text!['type'], '3058');
  assert.equal(known.get('_bangolufsen._tcp')!.port, apiPort);
  const { production } = await get('product/info');
  assert.deepEqual([production.typeNumber, production.itemNumber, production.serialNumber], ['3058', '1454530', '90000001']);
  const { beoDevice } = (await (await fetch(`http://127.0.0.1:${port}/BeoDevice`)).json()) as Json;
  assert.deepEqual(beoDevice.productId, { productType: 'EZ4', typeNumber: '3058', serialNumber: '90000001', itemNumber: '1454530' });
  await product.stop();
  assert.equal(known.size, 0);
});

test('a page there is not is told, and never answered with nothing', async (t) => {
  const { product, api } = await core(t);
  const asked: object[] = [];
  product.on('unhandled', (question) => asked.push(question));
  assert.equal((await fetch(`${api}/hdmi/other`)).status, 404);
  assert.deepEqual(asked, [{ method: 'GET', path: '/api/v1/hdmi/other' }]);
  assert.equal((await fetch(`${api}/beolink/audioleader`)).status, 204);
  assert.equal((await fetch(`${api}/%E0%A4%A`)).status, 400);
});

test('the power is told to a question with bare line ends', async (t) => {
  const { apiPort } = await core(t);
  const socket = connect(apiPort, '127.0.0.1');
  let answer = '';
  socket.on('data', (data) => (answer += data));
  socket.write('GET /api/v1/state/power HTTP/1.0\nHost: x\n\n');
  await once(socket, 'close');
  assert.match(answer, /^HTTP\/1\.1 200 /);
  assert.match(answer, /\{"value":"networkStandby"\}$/);
});

test('the changer shows six discs, and takes the name the app gives it', async (t) => {
  const { product, get, send } = await core(t);
  assert.equal((await get('classics-adapter')).state, 'ready');
  assert.deepEqual(Object.keys(await get('content?startWith=classicsAdapter%3A%2F%2FCD%2F')), [1, 2, 3, 4, 5, 6].map((disc) => `classicsAdapter://CD/${disc}`));

  const walk = async (): Promise<Json[]> => {
    const menu = await get('remote');
    const root = Object.values(menu).find((item) => !item.parentMenuItemId)!;
    assert.equal(root.label, 'MUSIC');
    const items = [];
    for (let id = root.firstChildMenuItemId; id; id = menu[id].nextSiblingMenuItemId) items.push(menu[id]);
    for (const [key, { id }] of Object.entries(menu)) assert.equal(key, id);
    return items;
  };
  const [changer, turntable] = await walk();
  assert.match(changer!.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual([changer!.content.contentUri, turntable!.content.contentUri], ['classicsAdapter', 'lineIn://turntable']);
  assert.equal(await send('PUT', `remote/${changer!.id}`, { ...changer, label: 'CD' }), 200);
  assert.deepEqual((await walk()).map(({ label }) => label), ['CD', 'Platenspeler']);

  product.setSources([{ id: 'turntable', name: 'Platenspeler' }]);
  assert.deepEqual((await walk()).map(({ label }) => label), ['Platenspeler']);
  assert.deepEqual(await get('content?startWith=classicsAdapter'), {});
  assert.deepEqual(await get('classics-adapter'), {});
});

test('a disc, a source and a source of another product are chosen, by address or by place in the list', async (t) => {
  const { product, get, send } = await core(t);
  const leader: AppLeader = { jid: SHAPE, name: 'Studio', source: { id: 'radio', name: 'B&O Radio' } };
  product.setBorrowed([leader]);
  const chosen: unknown[] = [];
  product.on('disc', (...disc) => chosen.push(disc));
  product.on('source', (id) => chosen.push(id));
  product.on('borrow', (one) => chosen.push(one));
  const trigger = (uri: string) => send('POST', `content/${encodeURIComponent(uri)}/trigger`);
  const places = Object.values(await get('remote')).filter((item) => item.parentMenuItemId);
  const place = (label: string): string => places.find((item) => item.label === label)!.id;

  assert.equal(await trigger('classicsAdapter://CD/3'), 200);
  assert.equal(await send('POST', `playback/sources/active/${encodeURIComponent('classicsAdapter://CD/6')}`), 200);
  assert.equal(await send('POST', `playback/sources/active/${place('Classics Adapter')}`), 200);
  assert.equal(await trigger('lineIn://turntable'), 200);
  assert.equal(await send('POST', `content-trigger/${place('B&O Radio (Studio)')}`), 200);
  assert.equal(await send('PUT', `content-trigger/${encodeURIComponent('classicsAdapter://CD/2')}`, { label: 'x' }), 200);
  assert.equal(await trigger('classicsAdapter://CD/7'), 404);
  assert.equal(await trigger('lineIn://gone'), 404);
  assert.deepEqual(chosen, [['bs9000', 3], ['bs9000', 6], 'bs9000', 'turntable', leader]);
});

test('the title of a disc has no other digits than its number', async (t) => {
  const { product, get } = await core(t);
  const title = async (track: Json): Promise<string> => {
    product.setPlaying({ source: 'bs9000', state: 'play', kind: 'linein', track: track as never, position: 0, leader: null });
    return (await get('playback/state')).metadata.title;
  };
  assert.equal(await title({ title: 'BeoSound 9000', disc: 5 }), 'CD 5');
  assert.equal(await title({ title: 'Track 12', disc: 5, number: 12 }), 'CD 5');
  assert.equal(await title({ title: 'Variatio 12 a 1 Clav.', disc: 5, number: 12 }), 'CD 5 · Variatio a Clav.');
  assert.equal(await title({ title: 'So What', disc: 4 }), 'CD 4 · So What');
  assert.equal(await title({ title: '', disc: 9 }), 'CD 1');
  const { metadata, source } = await get('playback/state');
  assert.deepEqual([metadata.source, source.type.value, source.id], ['classicsAdapter', 'classicsAdapter', 'classicsAdapter://CD/1']);
});

test('all there is to know is told on connecting, and after that only what changed', async (t) => {
  const { product, newsPort } = await core(t);
  product.setVolume(30);
  product.setListeners({ available: [SHAPE, M3], playing: [SHAPE] });
  const { heard } = await listen(t, newsPort);
  const first = await heard(8);
  assert.deepEqual(
    first.map(({ eventType }) => eventType.replace('WebSocketEvent', '')),
    ['PowerState', 'Volume', 'SourceChange', 'PlaybackSource', 'PlaybackState', 'PlaybackMetadata', 'PlaybackProgress', 'BeolinkJoinResult'],
  );
  assert.equal(first[0]!.eventData['value'], 'networkStandby');
  assert.deepEqual(first[1]!.eventData['level'], { level: 30 });

  const track = { title: 'Dakota', artist: 'Stereophonics', duration: 240 };
  product.setPlaying({ source: 'turntable', state: 'play', kind: 'linein', track, position: 3, leader: null });
  assert.equal((await heard(5)).find(({ eventType }) => eventType === 'WebSocketEventPowerState')?.eventData['value'], 'on');
  await wait(30);
  await heard(0);
  product.setPlaying({ source: 'turntable', state: 'play', kind: 'linein', track, position: 4, leader: null });
  assert.deepEqual(await heard(1), [{ eventType: 'WebSocketEventPlaybackProgress', eventData: { id: '1', progress: 4, totalDuration: 240 } }]);
});

test('a room is taken along and let go, and the app hears so when it is', async (t) => {
  const { product, newsPort, get, send } = await core(t);
  product.setListeners({ available: [SHAPE], playing: [] });
  product.setPlaying({ source: 'turntable', state: 'play', kind: 'linein', track: null, position: 0, leader: null });
  const { heard } = await listen(t, newsPort);
  await heard(7);
  const asked: unknown[] = [];
  product.on('join', (jid) => asked.push(['join', jid]));
  product.on('leave', (jid) => asked.push(['leave', jid]));

  assert.equal(await send('POST', `beolink/expand/${SHAPE}`), 202);
  assert.equal(await send('POST', `beolink/expand/${M3}`), 404);
  assert.deepEqual(await get('beolink/listeners'), []);
  product.setListeners({ available: [], playing: [SHAPE] });
  const [news] = await heard(1);
  const { requestID, ...result } = news!.eventData;
  assert.match(requestID, /^[0-9a-f-]{36}$/);
  assert.deepEqual(result, { jid: SHAPE, status: 'joined', type: 'expand', error: 'ok' });
  assert.deepEqual(await get('beolink/listeners'), [{ jid: SHAPE, audioTransport: 'wireless' }]);
  assert.deepEqual(await get('beolink/available-listeners'), [{ jid: SHAPE }]);
  assert.equal((await get('beolink/audioleader')).jid, product.jid);

  assert.equal(await send('POST', `beolink/unexpand/${SHAPE}`), 202);
  product.setListeners({ available: [SHAPE], playing: [] });
  assert.equal((await heard(1))[0]!.eventData['value'], 'beolinkListeners');
  assert.deepEqual(asked, [['join', SHAPE], ['leave', SHAPE]]);
});

test('a room that plays along names the product it hears', async (t) => {
  const { product, get, send } = await core(t);
  const leader: AppLeader = { jid: SHAPE, name: 'Studio', source: { id: 'radio', name: 'B&O Radio', type: 'TUNEIN' } };
  product.setPlaying({ source: null, state: 'play', kind: 'music', track: { title: 'NPO 1' }, position: 0, leader });
  const { source, metadata } = await get('playback/state');
  assert.deepEqual([source.type.value, source.name, metadata.title], ['beolink', 'Studio', 'NPO 1']);
  assert.equal(metadata.remoteLeader.jid, SHAPE);
  assert.equal((await get('beolink/audioleader')).jid, SHAPE);
  const off = once(product, 'off');
  assert.equal(await send('POST', 'beolink/leave'), 202);
  await off;
});

test('the buttons, the volume and the power of the app are heard', async (t) => {
  const { product, get, send } = await core(t);
  product.setPlaying({ source: 'turntable', state: 'play', kind: 'linein', track: null, position: 0, leader: null });
  const done: unknown[] = [];
  product.on('command', (command) => done.push(command));
  product.on('level', (level) => done.push(level));
  product.on('muted', (muted) => done.push(muted));
  product.on('off', () => done.push('off'));
  for (const command of ['play', 'pause', 'stop', 'skip', 'prev']) assert.equal(await send('POST', `playback/command/${command}`), 200);
  assert.equal(await send('POST', 'playback/command/constructor'), 404);
  assert.equal(await send('PUT', 'sound/volume/level', { level: 140 }), 201);
  assert.equal(await send('PUT', 'sound/volume/mute', { muted: true }), 201);
  assert.equal(await send('PUT', 'state/standby'), 200);
  assert.deepEqual(done, ['play', 'pause', 'stop', 'next', 'previous', 100, true, 'off']);
  assert.deepEqual(await get('state/power'), { value: 'networkStandby' });
  assert.equal(await send('PUT', 'state/power', { value: 'on' }), 200);
  assert.deepEqual(await get('state/power'), { value: 'on' });
});

test('a port that is taken ends the start, and leaves nothing open', async (t) => {
  const { apiPort, port } = await core(t);
  const publisher = { start: async () => undefined, publish: () => assert.fail('announced'), unpublish: () => undefined };
  const [older, newsPort] = [await free(), await free()];
  const second = new ConnectCore({ name: 'Keuken', serial: '90000002', address: '127.0.0.1', port: older, apiPort, newsPort, publisher });
  await assert.rejects(second.start(), { code: 'EADDRINUSE' });
  await assert.rejects(ConnectCore.fits('127.0.0.1', [older, apiPort]), { code: 'EADDRINUSE' });
  await ConnectCore.fits('127.0.0.1', [older, newsPort]);
  const third = new ConnectCore({ name: 'Keuken', serial: '90000002', address: '127.0.0.1', port, apiPort: older, newsPort, publisher });
  await assert.rejects(third.start(), { code: 'EADDRINUSE' });
  await assert.rejects(fetch(`http://127.0.0.1:${older}/`));
});

test('speakers on the USB socket are there with a side each, and lead to the pair itself', async (t) => {
  const { product, get, send } = await core(t, { speakers: { type: 'Beolab 50', serial: '90000060' } });
  const { items } = await get('output/speakers');
  assert.deepEqual(items.map(({ id, type, outputType, status, serialNumber }: Json) => [id, type, outputType, status, serialNumber]), [
    ['usb_speaker_90000060_0', 'Beolab 50', 'usb', 'online', '90000060'],
    ['usb_speaker_2_1', 'Beolab 50', 'usb', 'online', ''],
  ]);
  assert.ok(items.every(({ isConfigurable }: Json) => isConfigurable === false), 'the picture of the product stays');

  const active = await get('sound/speakergroup/active');
  assert.deepEqual(items[0].speakerGroups, [active['id']]);
  const page = `sound/speakergroup/${active['id']}`;
  const roles = async () => (await get(page))['items'].map(({ id, role }: Json) => [id, role]);
  assert.deepEqual(await roles(), [['usb_speaker_90000060_0', 'None'], ['usb_speaker_2_1', 'None']], 'the app offers to set them up');

  const told: unknown[] = [];
  product.on('speakers', (speakers) => told.push(speakers));
  assert.equal(await send('PUT', page, { items: [{ id: 'usb_speaker_90000060_0', role: 'None' }] }), 202);
  assert.equal(told.length, 0);
  assert.equal(await send('PUT', page, { items: [{ id: 'usb_speaker_90000060_0', role: 'LeftFront' }] }), 202);
  assert.equal(await send('PUT', page, { items: [{ id: 'usb_speaker_90000060_0', role: 'LeftFront' }] }), 202);
  assert.deepEqual(told, [{ type: 'Beolab 50', serial: '90000060', linked: true }]);
  assert.deepEqual(await roles(), [['usb_speaker_90000060_0', 'LeftFront'], ['usb_speaker_2_1', 'RightFront']]);
});

test('without speakers there is no page about them', async (t) => {
  const { api } = await core(t);
  for (const page of ['output/speakers', 'sound/speakergroup', 'sound/speakergroup/active']) assert.equal((await fetch(`${api}/${page}`)).status, 404, page);
});

test('the four buttons of the app have a text, also when there is less to choose', async (t) => {
  const { product, get, send } = await core(t);
  const presets = await get('setup/presets');
  assert.deepEqual(Object.keys(presets), ['1', '2', '3', '4'], 'with less than four the app shows no text at all');
  assert.deepEqual(Object.values(presets).map(({ title, source }: Json) => [title, source]), [
    ['BeoSound 9000', { value: 'classicsAdapter' }],
    ['Platenspeler', { value: 'lineIn' }],
    ['', { value: 'unknown' }],
    ['', { value: 'unknown' }],
  ]);
  const chosen: string[] = [];
  product.on('source', (id) => chosen.push(id));
  assert.equal(await send('POST', 'playback/preset/2/trigger'), 200);
  assert.equal(await send('POST', 'playback/preset/3/trigger'), 404);
  assert.deepEqual(chosen, ['turntable']);
});

const queueOf = (ids: string[], current = 1) => {
  const state = { ids, current, shuffle: false, repeat: 'off' as 'off' | 'all' | 'one' };
  const queue = (start: number, count: number) => ({ items: state.ids.slice(start, start + count).map((id) => ({ id, title: `Track ${id}`, artist: 'Miles Davis', duration: 60, image: `http://192.0.2.1/${id}.jpg` })), total: state.ids.length, current: state.current, shuffle: state.shuffle, repeat: state.repeat });
  return { state, queue };
};

test('the app gets the whole queue, twenty at a time', async (t) => {
  const { state, queue } = queueOf(Array.from({ length: 45 }, (_, index) => `t${index}`));
  const { product, get, newsPort } = await core(t, { queue });
  assert.deepEqual([await get('playback/queue'), await get('playback/queue/count')], [{ items: [] }, { count: 0 }], 'nothing plays from it yet');
  product.setPlaying({ source: null, state: 'play', track: { title: 'Track t1' } });
  const playing = await get('playback/state');
  assert.deepEqual([playing.source.type.value, playing.source.isSeekable, playing.metadata.source], ['dlna', true, 'dlna'], 'only then the app shows a queue');

  const all: Json[] = [];
  for (let after = '', more = true; more; ) {
    const { items } = await get(`playback/queue?count=20&details=true&after_id=${after}`);
    all.push(...items);
    after = items.at(-1).queueId;
    more = items.length === 20;
  }
  assert.deepEqual(all.map(({ title }) => title), state.ids.map((id) => `Track ${id}`));
  assert.equal(new Set(all.map(({ queueId }) => queueId)).size, 45);
  assert.equal(all[1]!.queueId, playing.metadata.queueId, 'the one that plays is marked by it');
  assert.equal(all[0]!.art.find(({ size }: Json) => size === 'medium').url, 'http://192.0.2.1/t0.jpg');
  assert.deepEqual(await get('playback/queue/count'), { count: 45 });

  const { heard } = await listen(t, newsPort);
  await heard(5);
  product.queueChanged();
  assert.deepEqual(await heard(1), [{ eventType: 'WebSocketEventNotification', eventData: { value: 'queueHasBeenChanged', code: '' } }]);

  product.setPlaying({ source: null, state: 'play', kind: 'radio', track: { title: 'News' } });
  assert.deepEqual([(await get('playback/queue')).items, (await get('playback/state')).metadata.queueId], [[], '00000000-0000-0000-0000-000000000000']);
});

test('what the app does to the queue is told by our own ids', async (t) => {
  const { state, queue } = queueOf(['a', 'b', 'c', 'd']);
  const { product, get, send } = await core(t, { queue });
  product.setPlaying({ source: null, state: 'play', track: { title: 'Track b' } });
  const changes: unknown[] = [];
  product.on('queue', (change) => changes.push(change));
  product.on('command', (command) => changes.push(command));
  product.on('seek', (seconds) => changes.push(seconds));
  const [a, b, c, d] = (await get('playback/queue')).items.map(({ queueId }: Json) => queueId);

  assert.equal(await send('POST', 'playback/queue/start', { id: c }), 201);
  assert.equal(await send('POST', `playback/queue/move?id=${a}&index=2`), 204);
  assert.equal(await send('POST', `playback/queue/move?id=${d}&index=0`), 204);
  assert.equal(await send('POST', `playback/queue/move?id=${b}&index=3`), 204);
  assert.deepEqual(changes.splice(0), [{ action: 'play', id: 'c' }, { action: 'move', id: 'a', before: 'd' }, { action: 'move', id: 'd', before: 'a' }, { action: 'move', id: 'b', before: null }]);

  state.ids = ['d', 'a', 'b'];
  assert.equal(await send('DELETE', `playback/queue/${a}`), 204, 'it is elsewhere by now');
  assert.equal(await send('DELETE', `playback/queue/${c}`), 400, 'it is gone');
  assert.equal(await send('POST', 'playback/queue/clear'), 201);
  assert.equal(await send('PUT', 'playback/seek?position_ms=61500'), 204);
  assert.deepEqual(changes.splice(0), [{ action: 'remove', id: 'a' }, { action: 'clear' }, 61.5]);

  assert.equal(await send('PUT', 'playback/queue/settings', { shuffle: true, repeat: 'none' }), 204);
  assert.deepEqual(changes.splice(0), ['shuffle'], 'only what is not so already');
  Object.assign(state, { shuffle: true, repeat: 'all' });
  assert.deepEqual(await get('playback/queue/settings'), { consume: false, gapless: true, repeat: 'all', shuffle: true });
});

test('tracks of a media server can be put in the queue, when we can play them', async (t) => {
  const { product, send } = await core(t, { plays: (url) => url.startsWith('http://192.0.2.1/') });
  const changes: unknown[] = [];
  product.on('queue', (change) => changes.push(change));
  const track = (uri: string, more: object = {}) => ({ index: 2, metadata: { title: 'So What', artistName: 'Miles Davis', art: [] }, provider: { value: 'dlna' }, type: 'track', uri, ...more });
  assert.equal(await send('POST', 'playback/queue', track('http://192.0.2.1/1.mp3', { startNowFromPosition: 2 })), 204);
  assert.equal(await send('POST', 'playback/queue', track('http://192.0.2.1/2.mp3', { index: 3 })), 204);
  assert.equal(await send('POST', 'playback/queue', track('http://192.0.2.9/3.mp3')), 400);
  assert.equal(await send('POST', 'playback/queue', { ...track('deezer:album:1'), type: 'playlist' }), 400);
  const added = { action: 'add', title: 'So What', artist: 'Miles Davis' };
  assert.deepEqual(changes, [{ ...added, url: 'http://192.0.2.1/1.mp3', index: 2, play: true }, { ...added, url: 'http://192.0.2.1/2.mp3', index: 3, play: false }]);
});
