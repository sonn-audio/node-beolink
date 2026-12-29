import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { test } from 'node:test';
import { AppProduct, type AppProductOptions, type AppQueueChange } from './appproduct.js';
import type { Service } from './discovery.js';
import { WebProduct } from './webproduct.js';
import type { ProductNews } from './news.js';

const free = async (): Promise<number> => {
  const { createServer } = await import('node:net');
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
};

async function room(t: { after(fn: () => unknown): void }, options: Partial<AppProductOptions> = {}) {
  const known = new Map<string, Service>();
  const publisher = {
    start: async () => undefined,
    publish: (service: Service) => void known.set(service.type, service),
    unpublish: (service: Service) => void known.delete(service.type),
  };
  const port = await free();
  const product = new AppProduct({ standbyMs: 30, name: 'Keuken', serial: '90000001', address: '127.0.0.1', port, publisher, sources: [{ id: 'turntable', name: 'Platenspeler' }, { id: 'radio1', name: 'Radio 1' }], ...options });
  await product.start();
  t.after(() => product.stop());
  return { product, known, port, origin: `http://127.0.0.1:${port}` };
}

const raw = async (port: number, text: string): Promise<string> => {
  const socket = connect(port, '127.0.0.1');
  let answer = '';
  socket.on('data', (data) => (answer += data));
  socket.write(text);
  await once(socket, 'close');
  return answer;
};

test('the app finds a room, and gets an answer to its ping with bare line ends', async (t) => {
  const { product, known, port } = await room(t);
  assert.equal(product.jid, '3051.1293042.90000001@products.bang-olufsen.com');
  const { text, ...remote } = known.get('_beoremote._tcp')!;
  assert.deepEqual(remote, { name: 'Keuken', type: '_beoremote._tcp', host: 'BeoSound-Core-90000001.local', port });
  assert.equal(text!['jid'], product.jid);
  assert.ok(text!['mac'], 'the app leaves out a product without one');
  assert.equal(await raw(port, 'GET /Ping HTTP/1.0\nHost: 127.0.0.1\nConnection: Close\n\n'), `HTTP/1.1 200 OK\r\nConnection: close\r\nDevice-Jid: ${product.jid}\r\nContent-Length: 0\r\n\r\n`);
  assert.match(await raw(port, 'GET /Other HTTP/1.0\nHost: x\n\n'), /^HTTP\/1\.1 400 /);
  await product.stop();
  assert.equal(known.size, 0);
});

test('the app adds a room: it reads it, gives it a name, and sees an update check end', async (t) => {
  const { product, origin } = await room(t);
  const device = await fetch(`${origin}/BeoDevice/`);
  assert.equal(device.headers.get('device-jid'), product.jid);
  const { beoDevice } = (await device.json()) as { beoDevice: { productId: object; productFriendlyName: { productFriendlyName: string } } };
  assert.deepEqual(beoDevice.productId, { productType: 'EZ3', typeNumber: '3051', serialNumber: '90000001', itemNumber: '1293042' });
  assert.equal(beoDevice.productFriendlyName.productFriendlyName, 'Keuken');
  const named = await fetch(`${origin}/BeoDevice/productFriendlyName/`, { method: 'PUT', body: '{"productFriendlyName":{"productFriendlyName":"Anders"}}' });
  assert.equal(((await named.json()) as { productFriendlyName: string }).productFriendlyName, 'Keuken');
  const state = async () => ((await (await fetch(`${origin}/BeoDevice/softwareUpdate/`)).json()) as { profile: { softwareUpdate: { state: { state: string } } } }).profile.softwareUpdate.state.state;
  assert.equal(await state(), 'idle');
  await fetch(`${origin}/BeoDevice/softwareUpdate/state`, { method: 'PUT', body: '{"state":{"state":"checkingForUpdates"}}' });
  assert.equal(await state(), 'checkingForUpdates');
  await new Promise((resolve) => setTimeout(resolve, 1700));
  assert.equal(await state(), 'idle');
});

test('an account the app hands over is not kept or given back', async (t) => {
  const { origin } = await room(t);
  const url = `${origin}/BeoDevice/credentials/credential`;
  const answer = await (await fetch(url, { method: 'POST', body: '{"secureToken":"geheim"}' })).text();
  assert.ok(!answer.includes('geheim'));
  assert.ok(!(await (await fetch(url)).text()).includes('geheim'));
});

test('sources are shown in the app and chosen there', async (t) => {
  const { product, origin } = await room(t);
  const { sources } = (await (await fetch(`${origin}/BeoZone/Zone/Sources/`)).json()) as { sources: [string, { friendlyName: string; sourceType: { type: string } }][] };
  assert.deepEqual(sources.map(([id, { friendlyName, sourceType }]) => [id, friendlyName, sourceType.type]), [
    [`linein-turntable:${product.jid}`, 'Platenspeler', 'LINE IN'],
    [`linein-radio1:${product.jid}`, 'Radio 1', 'LINE IN'],
  ]);
  const chosen: string[] = [];
  product.on('source', (id) => chosen.push(id));
  product.on('off', () => chosen.push('off'));
  const choose = (id: string) => fetch(`${origin}/BeoZone/Zone/ActiveSources/`, { method: 'POST', body: JSON.stringify({ primaryExperience: { source: { id, friendlyName: 'x' } } }) });
  assert.equal((await choose(`linein-radio1:${product.jid}`)).status, 200);
  // It is no longer there: nothing starts, and it is no error either.
  assert.equal((await choose(`linein-gone:${product.jid}`)).status, 200);
  await fetch(`${origin}/BeoZone/Zone/ActiveSources/primaryExperience`, { method: 'DELETE' });
  assert.deepEqual(chosen, ['radio1', 'off']);
});

test('the sources of other products stand below those of the room, and are chosen under their own number', async (t) => {
  const { product, origin } = await room(t);
  const lineIn = { jid: '3051.1293042.12345678@products.bang-olufsen.com', name: 'Core', source: { id: 'linein', name: 'Line-In', type: 'LINE IN', category: 'MUSIC' } };
  product.setBorrowed([lineIn]);
  const { sources } = (await (await fetch(`${origin}/BeoZone/Zone/Sources/`)).json()) as { sources: [string, { borrowed: boolean; product: { friendlyName: string } }][] };
  assert.deepEqual(sources.map(([id, { borrowed, product: { friendlyName } }]) => [id.split(':')[0], borrowed, friendlyName]), [['linein-turntable', false, 'Keuken'], ['linein-radio1', false, 'Keuken'], ['linein', true, 'Core']]);
  const chosen: unknown[] = [];
  product.on('borrow', (one) => chosen.push(one));
  product.on('source', (one) => chosen.push(one));
  const id = `linein:${lineIn.jid}`;
  const answer = await fetch(`${origin}/BeoZone/Zone/ActiveSources`, { method: 'POST', body: JSON.stringify({ primaryExperience: { source: { id } } }) });
  assert.deepEqual(((await answer.json()) as { activeSources: object }).activeSources, { primary: id, primaryJid: lineIn.jid });
  assert.deepEqual(chosen, [lineIn]);
});

test('what plays is followed and controlled as on any product', async (t) => {
  const { product, origin } = await room(t);
  product.setVolume(50);
  const news: ProductNews[] = [];
  const asked: unknown[] = [];
  product.on('command', (command) => asked.push(command));
  product.on('level', (level) => asked.push(level));
  product.on('muted', (muted) => asked.push(muted));
  const app = new WebProduct(origin);
  app.on('news', (one) => news.push(one));
  app.start();
  t.after(() => app.stop());
  await once(app, 'online');
  const heard = async (type: ProductNews['type'], count = 1) => {
    for (let i = 0; i < 100 && news.filter((one) => one.type === type).length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    return news.filter((one) => one.type === type).at(-1) as Record<string, unknown> | undefined;
  };
  assert.deepEqual(await heard('volume'), { type: 'volume', level: 45, muted: false, maximum: 90 });
  product.setPlaying({ source: 'turntable', state: 'play', track: { title: 'So What', artist: 'Miles Davis', duration: 562 }, position: 7 });
  const source = await heard('source', 2);
  assert.equal((source!['source'] as { name: string }).name, 'Platenspeler');
  assert.equal(source!['state'], 'play');
  assert.equal((await heard('track'))!['title'], 'So What');
  product.setPlaying({ source: null, state: 'play', kind: 'radio', track: { title: 'NPO Radio 1' } });
  assert.equal((await heard('station'))!['name'], 'NPO Radio 1');
  await app.command('pause');
  await app.command('next');
  await fetch(`${origin}/BeoZone/Zone/Stream/Forward/Release`, { method: 'POST' });
  await app.setLevel(90);
  await fetch(`${origin}/BeoZone/Zone/Sound/Volume/Speaker/Muted`, { method: 'PUT', body: '{"muted":true}' });
  assert.deepEqual(asked, ['pause', 'next', 100, true]);
});

test('a question without an answer is told, and too much is refused', async (t) => {
  const { product, origin } = await room(t);
  const unknown: object[] = [];
  product.on('unhandled', (question) => unknown.push(question));
  assert.equal((await fetch(`${origin}/BeoHome/trigger/`)).status, 404);
  assert.deepEqual(unknown, [{ method: 'GET', path: '/BeoHome/trigger' }]);
  assert.equal((await fetch(`${origin}/BeoZone/Zone/ActiveSources`, { method: 'POST', body: 'x'.repeat(70_000) }).catch(() => ({ status: 413 }))).status, 413);
});

test('a room that plays along shows what the other product plays, and whose it is', async (t) => {
  const { product, origin } = await room(t);
  const leader = { jid: '3051.1293042.90000009@products.bang-olufsen.com', name: 'Zolder', source: { id: 'beoradio', name: 'B&O Radio', type: 'BEO RADIO', category: 'RADIO' } };
  type Active = { primaryExperience: { source: { id?: string; friendlyName?: string; product?: object }; listenerList?: { listener: { jid: string }[] } }; activeSources: { primary: string; primaryJid: string } };
  const active = async () => (await (await fetch(`${origin}/BeoZone/Zone/ActiveSources/`)).json()) as Active;
  product.setPlaying({ source: null, state: 'play', leader });
  const { primaryExperience, activeSources } = await active();
  assert.deepEqual(activeSources, { primary: `beoradio:${leader.jid}`, primaryJid: leader.jid });
  assert.equal(primaryExperience.source.friendlyName, 'B&O Radio');
  assert.deepEqual(primaryExperience.source.product, { jid: leader.jid, friendlyName: 'Zolder' });
  assert.deepEqual(primaryExperience.listenerList!.listener.map(({ jid }) => jid), [leader.jid, product.jid]);
  product.setPlaying({ source: 'radio1', state: 'play' });
  assert.equal((await active()).activeSources.primaryJid, product.jid);
  product.setPlaying({ source: null, state: 'stop', leader });
  assert.deepEqual((await active()).activeSources, { primary: '', primaryJid: '' });
});

test('the app is offered what can play along with the room, and its choice there is heard', async (t) => {
  const { product, origin } = await room(t);
  const [one, two] = ['2797.1293039.90000011@products.bang-olufsen.com', '3051.1293042.90000012@products.bang-olufsen.com'] as const;
  const asked: string[] = [];
  product.on('join', (jid) => asked.push(`join ${jid}`));
  product.on('leave', (jid) => asked.push(`leave ${jid}`));
  product.on('off', () => asked.push('off'));
  product.setPlaying({ source: null, state: 'play' });
  product.setListeners({ available: [one, two], playing: [two] });
  type Active = { primaryExperience: { source: { linkable: boolean }; listenerList: { listener: { jid: string }[]; _capabilities: { value: Record<string, string[]> } } } };
  const { primaryExperience } = (await (await fetch(`${origin}/BeoZone/Zone/ActiveSources/`)).json()) as Active;
  assert.equal(primaryExperience.source.linkable, true);
  assert.deepEqual(primaryExperience.listenerList.listener.map(({ jid }) => jid), [product.jid, two]);
  assert.deepEqual(primaryExperience.listenerList._capabilities.value['listener.jid']!.sort(), [one, product.jid, two].sort());
  const experience = `${origin}/BeoZone/Zone/ActiveSources/primaryExperience`;
  assert.equal((await fetch(experience, { method: 'POST', body: JSON.stringify({ listener: { jid: one } }) })).status, 200);
  await fetch(`${experience}/?jid=${encodeURIComponent(two)}`, { method: 'DELETE' });
  await fetch(`${experience}/?jid=${encodeURIComponent(product.jid)}`, { method: 'DELETE' });
  await fetch(experience, { method: 'DELETE' });
  assert.deepEqual(asked, [`join ${one}`, `leave ${two}`, 'off', 'off']);
});

test('the open news names those that play along as a plain list', async (t) => {
  const { product, origin } = await room(t);
  const other = '2797.1293039.90000011@products.bang-olufsen.com';
  product.setPlaying({ source: null, state: 'play' });
  const reader = (await fetch(`${origin}/BeoNotify/Notifications`)).body!.getReader();
  t.after(() => reader.cancel());
  let text = '';
  const until = async (word: string) => {
    while (!text.includes(word)) text += new TextDecoder().decode((await reader.read()).value);
  };
  await until('SOFTWARE_UPDATE_STATE');
  product.setListeners({ available: [other], playing: [other] });
  await until('SOURCE_EXPERIENCE_CHANGED');
  await until(other);
  const news = text.split('\r\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line).notification);
  assert.deepEqual(news.find(({ type }) => type === 'SOURCE').data.primaryExperience.listener, [product.jid]);
  assert.deepEqual(news.find(({ type }) => type === 'SOURCE_EXPERIENCE_CHANGED').data.primaryExperience.listener, [other, product.jid]);
});

test('the app hears of another list and of a room that goes off, and sees what sort of thing plays', async (t) => {
  const { product, origin } = await room(t);
  const reader = (await fetch(`${origin}/BeoNotify/Notifications`)).body!.getReader();
  t.after(() => reader.cancel());
  let text = '';
  const news = () => text.split('\r\n').filter((line) => line.startsWith('{') && line.endsWith('}')).map((line) => JSON.parse(line).notification as { type: string; data: Record<string, never> });
  const until = async (type: string) => {
    while (!news().some((one) => one.type === type)) text += new TextDecoder().decode((await reader.read()).value);
    const got = news();
    text = '';
    return got;
  };
  await until('SOFTWARE_UPDATE_STATE');
  const list = [{ id: 'turntable', name: 'Platenspeler' }];
  product.setSources(list);
  product.setSources([...list]);
  product.setBorrowed([]);
  product.setPlaying({ source: 'turntable', state: 'play', kind: 'linein' });
  assert.deepEqual((await until('PROGRESS_INFORMATION')).map(({ type }) => type), ['SOURCE_LIST_CHANGED', 'SOURCE', 'NOW_PLAYING_ENDED', 'PROGRESS_INFORMATION']);

  type Active = { primaryExperience: { source: { id: string; sourceType: { type: string } } } };
  const type = async () => ((await (await fetch(`${origin}/BeoZone/Zone/ActiveSources/`)).json()) as Active).primaryExperience.source.sourceType.type;
  assert.equal(await type(), 'A.AUX');
  product.setPlaying({ source: null, state: 'play', kind: 'music', track: { title: 'So What' } });
  assert.equal(await type(), 'MUSIC');
  assert.equal((await until('PROGRESS_INFORMATION')).find((one) => one.type === 'NOW_PLAYING_STORED_MUSIC')!.data['duration'], 1);
  product.setPlaying({ source: null, state: 'play', kind: 'radio', track: { title: 'So What', artist: 'Miles Davis', station: 'Radio 4' } });
  assert.equal(await type(), 'BEO RADIO');
  const { name, liveDescription } = (await until('PROGRESS_INFORMATION')).find((one) => one.type === 'NOW_PLAYING_NET_RADIO')!.data;
  assert.deepEqual([name, liveDescription], ['Radio 4', 'Miles Davis - So What']);

  product.setPlaying({ source: null, state: 'pause', kind: 'radio' });
  product.setPlaying({ source: null, state: 'stop' });
  product.setPlaying({ source: null, state: 'play' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  product.setPlaying({ source: null, state: 'stop' });
  const off = (await until('SHUTDOWN')).map(({ type, data }) => [type, data['state'] ?? data['reason'] ?? null]);
  assert.deepEqual(off.filter(([type]) => type === 'PROGRESS_INFORMATION' || type === 'SHUTDOWN').slice(-4), [
    ['PROGRESS_INFORMATION', 'stop'],
    ['PROGRESS_INFORMATION', 'play'],
    ['PROGRESS_INFORMATION', 'stop'],
    ['SHUTDOWN', 'standby'],
  ]);
});

test('the app reads the queue from a hundred before what plays, page by page, and can change it', async (t) => {
  const items = Array.from({ length: 450 }, (_, index) => ({ id: `q/${index}`, title: `Nummer ${index}`, artist: 'Miles Davis', duration: 60 }));
  let current = 150;
  let known = true;
  const { product, origin } = await room(t, {
    queue: (start, count) => (known ? { items: items.slice(start, start + count), total: items.length, current, shuffle: true, repeat: 'all' } : null),
  });
  type Page = { playQueue: { id: string; offset: number; startOffset: number; total: number; playNowId: string; random: string; repeat: string; revision: number; playQueueItem: { id: string; track: { name: string; artistName: string }; _links?: Record<string, { href: string }> }[]; _links: Record<string, { href: string }> } };
  const base = `${origin}/BeoZone/Zone/PlayQueue/`;
  const read = async (href: string) => ((await (await fetch(new URL(href, base))).json()) as Page).playQueue;
  const first = './?offset=-100&count=200';
  assert.deepEqual((await read(first)).playQueueItem, [], 'nothing plays');

  product.setPlaying({ source: null, state: 'play', kind: 'music', track: { title: 'Nummer 150', duration: 60 } });
  const page = await read(first);
  assert.deepEqual([page.id, page.offset, page.startOffset, page.total, page.playNowId, page.random, page.repeat], ['music', -100, -150, 450, 'q/150', 'random', 'repeatAll']);
  assert.deepEqual([page.playQueueItem.length, page.playQueueItem[0]!.id, page.playQueueItem[0]!.track.artistName], [200, 'q/50', 'Miles Davis']);
  const second = await read(page._links['next']!.href);
  assert.deepEqual([second.playQueueItem.length, second.playQueueItem[0]!.id, second.startOffset, second._links['next']], [200, 'q/250', -150, undefined]);

  current = 2;
  const early = await read(first);
  assert.deepEqual([early.offset, early.playQueueItem[0]!.id, early.playQueueItem.length], [-2, 'q/0', 102]);
  assert.equal((await read(early._links['next']!.href)).playQueueItem[0]!.id, 'q/102');

  const asked: AppQueueChange[] = [];
  const commands: string[] = [];
  product.on('queue', (change) => asked.push(change));
  product.on('command', (command) => commands.push(command));
  const send = async (method: string, href: string, body?: object) => (await fetch(new URL(href, base), { method, ...(body ? { body: JSON.stringify(body) } : {}) })).status;
  const links = early.playQueueItem[3]!._links!;
  assert.equal(await send('POST', early._links['/relation/playpointer']!.href, { playPointer: { playQueueItemId: 'q/5', position: 0 } }), 200);
  assert.equal(await send('POST', './PlayPointer', { playPointer: { playQueueItemId: 'q/5', position: 30 } }), 404);
  assert.equal(await send('DELETE', links['/relation/delete']!.href), 200);
  assert.equal(await send('POST', links['/relation/move']!.href.replace('{movebeforeid}', encodeURIComponent('q/1')), {}), 200);
  assert.equal(await send('POST', links['/relation/move']!.href.replace('{movebeforeid}', ''), {}), 200);
  assert.equal(await send('DELETE', './'), 200);
  assert.equal(await send('POST', './?instantplay', { playQueueItem: {} }), 404);
  assert.equal(await send('DELETE', './%E0%A4%A'), 404);
  assert.equal(await send('POST', '../List/Shuffle', {}), 200);
  assert.deepEqual(asked, [{ action: 'play', id: 'q/5' }, { action: 'remove', id: 'q/3' }, { action: 'move', id: 'q/3', before: 'q/1' }, { action: 'move', id: 'q/3', before: null }, { action: 'clear' }]);
  assert.deepEqual(commands, ['shuffle']);

  known = false;
  product.setPlaying({ source: null, state: 'play', kind: 'music', track: { title: 'Via AirPlay' } });
  const alone = await read(first);
  assert.deepEqual([alone.total, alone.playQueueItem[0]!.track.name, alone.playQueueItem[0]!._links, alone.playNowId], [1, 'Via AirPlay', undefined, alone.playQueueItem[0]!.id]);
  product.setPlaying({ source: null, state: 'play', kind: 'radio', track: { title: 'Radio 1' } });
  assert.equal((await read(first)).total, 0);
});

test('the app is told once of a queue that changed, and hears the place in it of what plays', async (t) => {
  let current = 0;
  const { product, origin } = await room(t, { queue: (start, count) => ({ items: [{ id: 'a', title: 'A' }, { id: 'b', title: 'A' }].slice(start, start + count), total: 2, current }) });
  const reader = (await fetch(`${origin}/BeoNotify/Notifications`)).body!.getReader();
  t.after(() => reader.cancel());
  const track = { title: 'A', duration: 60 };
  product.setPlaying({ source: null, state: 'play', track });
  product.setPlaying({ source: null, state: 'play', track, position: 1 });
  current = 1;
  product.setPlaying({ source: null, state: 'play', track });
  product.queueChanged();
  product.setPlaying({ source: null, state: 'play', kind: 'radio', track });
  product.queueChanged();
  product.setVolume(42);
  let text = '';
  while (!text.includes('"level":38')) text += new TextDecoder().decode((await reader.read()).value);
  const news = text.split('\r\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line).notification as { type: string; data: { playQueueItemId?: string; playQueueId?: string } });
  assert.deepEqual(news.filter(({ type }) => type === 'NOW_PLAYING_STORED_MUSIC').map(({ data }) => data.playQueueItemId), ['a', 'b']);
  assert.deepEqual(news.filter(({ type }) => type === 'PLAY_QUEUE_CHANGED').map(({ data }) => data.playQueueId), ['music', 'music']);
});
