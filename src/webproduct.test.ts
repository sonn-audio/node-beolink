import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { readNews, readSources, type ProductNews } from './news.js';
import { WebProduct } from './webproduct.js';

const ORIGIN = 'http://192.0.2.1:8080';
const said = (type: string, data: object) => ({ notification: { type, data } });

test('what a product says is read: source, track, station, time and volume', () => {
  const source = { id: 'beoradio:1.2.3@x', friendlyName: 'B&O Radio', sourceType: { type: 'BEO RADIO' }, category: 'RADIO', product: { jid: '1.2.3@x', friendlyName: 'Core' } };
  assert.deepEqual(readNews(said('SOURCE', { primary: 'beoradio:1.2.3@x', primaryJid: '1.2.3@x', primaryExperience: { source, state: 'play' } }), ORIGIN), {
    type: 'source',
    source: { name: 'B&O Radio', id: 'beoradio:1.2.3@x', jid: '1.2.3@x', type: 'BEO RADIO', category: 'RADIO', product: 'Core' },
    state: 'play',
  });
  assert.deepEqual(readNews(said('SOURCE', {}), ORIGIN), { type: 'source', source: { id: '' } });
  assert.deepEqual(readNews(said('SOURCE_EXPERIENCE_CHANGED', { primaryExperience: { source, listener: ['4.5.6@x', '1.2.3@x'] } }), ORIGIN), { type: 'listeners', listeners: ['4.5.6@x', '1.2.3@x'] });
  assert.deepEqual(
    readNews(said('NOW_PLAYING_STORED_MUSIC', { name: 'So What', artist: 'Miles Davis', album: '', duration: 562, trackImage: [{ url: '/art/1.jpg' }], playQueueItemId: 'plid-1' }), ORIGIN),
    { type: 'track', title: 'So What', artist: 'Miles Davis', image: `${ORIGIN}/art/1.jpg`, duration: 562, item: 'plid-1' },
  );
  assert.deepEqual(readNews(said('NOW_PLAYING_NET_RADIO', { name: 'RTV Noord', liveDescription: 'Waar je Groningen hoort', image: [{ url: 'http://x/1.png' }] }), ORIGIN), {
    type: 'station',
    name: 'RTV Noord',
    text: 'Waar je Groningen hoort',
    image: 'http://x/1.png',
  });
  assert.deepEqual(readNews(said('PROGRESS_INFORMATION', { state: 'preparing', position: 7, totalDuration: 315 }), ORIGIN), { type: 'progress', position: 7, duration: 315 });
  assert.deepEqual(readNews(said('VOLUME', { speaker: { level: 25, muted: false, range: { minimum: 0, maximum: 90 } } }), ORIGIN), { type: 'volume', level: 25, muted: false, maximum: 90 });
  assert.deepEqual(readNews(said('NOW_PLAYING_ENDED', {}), ORIGIN), { type: 'ended' });
  assert.equal(readNews(said('SOFTWARE_UPDATE_STATE', { state: 'idle' }), ORIGIN), null);
  assert.equal(readNews('x', ORIGIN), null);
});

test('a source is for others when it is open, or the line input', () => {
  const shareable = (type: string, scheme: string, linkable = true) => {
    const source = { id: 'x:1.2.3@x', sourceType: { type }, linkable, contentProtection: { schemeList: [scheme] } };
    const news = readNews(said('SOURCE', { primaryExperience: { source } }), ORIGIN);
    return news?.type === 'source' && news.source?.shareable === true;
  };
  assert.deepEqual([shareable('BEO RADIO', 'NONE'), shareable('LINE IN', 'PROPRIETARY'), shareable('HDMI', 'DECIMATE')], [true, true, true]);
  assert.deepEqual([shareable('SPOTIFY', 'PROPRIETARY'), shareable('LINE IN', 'BLOCK'), shareable('LINE IN', 'NONE', false)], [false, false, false]);
});

test('the sources of a product are its own that are in use, without those it borrows', () => {
  const one = (id: string, rest: object = {}) => [`${id}:1.2.3@x`, { id: `${id}:1.2.3@x`, friendlyName: id, sourceType: { type: 'LINE IN' }, category: 'MUSIC', inUse: true, borrowed: false, linkable: true, contentProtection: { schemeList: ['PROPRIETARY'] }, product: { jid: '1.2.3@x', friendlyName: 'Core' }, ...rest }];
  assert.deepEqual(readSources({ sources: [one('linein'), one('aux', { inUse: false }), one('radio', { borrowed: true })] }), [
    { name: 'linein', id: 'linein:1.2.3@x', jid: '1.2.3@x', type: 'LINE IN', category: 'MUSIC', product: 'Core', shareable: true, linkable: true },
  ]);
  assert.deepEqual(readSources(null), []);
});

test('a product is followed, over a lost connection, and does what it is asked', async (t) => {
  const asked: string[] = [];
  const ears: ServerResponse[] = [];
  const web = createServer((request, response) => {
    if (request.url === '/BeoNotify/Notifications?timeout=86400') {
      ears.push(response);
      const line = JSON.stringify(said('VOLUME', { speaker: { level: 20 + ears.length, range: { maximum: 90 } } }));
      response.write(`${line.slice(0, 30)}`);
      setTimeout(() => response.write(`${line.slice(30)}\n\nnot json\n`), 10);
      return;
    }
    let body = '';
    request.on('data', (data) => (body += data));
    request.on('end', () => {
      asked.push(`${request.method} ${request.url} ${body}`.trim());
      if (request.url!.endsWith('/Pause')) response.statusCode = 404;
      response.end(JSON.stringify({ speaker: { level: 40, range: { maximum: 90 } } }));
    });
  }).listen(0, '127.0.0.1');
  await once(web, 'listening');
  const product = new WebProduct(`127.0.0.1:${(web.address() as AddressInfo).port}`);
  t.after(() => {
    product.stop();
    web.close();
    web.closeAllConnections();
  });
  const heard: ProductNews[] = [];
  product.on('news', (news) => heard.push(news));
  await product.stepLevel(5);
  assert.equal(product.level, 45, 'it is asked for its level first');
  heard.length = 0;
  product.start();
  await once(product, 'news');
  assert.deepEqual([product.level, product.maximum], [21, 90]);
  await Promise.all([product.setLevel(50), product.setLevel(60), product.stepLevel(60)]);
  assert.deepEqual([product.level, product.asked?.level], [90, 90]);
  await product.command('next');
  await product.command('join', 'a b');
  await assert.rejects(product.command('pause'), /http 404/);
  await product.takeAlong('1.2.3@x');
  await product.choose('linein:1.2.3@x');
  await product.letGo();
  assert.deepEqual(asked, [
    'GET /BeoZone/Zone/Sound/Volume/Speaker',
    'PUT /BeoZone/Zone/Sound/Volume/Speaker/Level {"level":45}',
    'PUT /BeoZone/Zone/Sound/Volume/Speaker/Level {"level":50}',
    'PUT /BeoZone/Zone/Sound/Volume/Speaker/Level {"level":90}',
    'POST /BeoZone/Zone/Stream/Forward',
    'POST /BeoZone/Zone/Device/OneWayJoin/a%20b',
    'POST /BeoZone/Zone/Stream/Pause',
    'POST /BeoZone/Zone/ActiveSources/primaryExperience {"listener":{"jid":"1.2.3@x"}}',
    'POST /BeoZone/Zone/ActiveSources {"primaryExperience":{"source":{"id":"linein:1.2.3@x"}}}',
    'DELETE /BeoZone/Zone/ActiveSources/primaryExperience',
  ]);
  ears[0]!.end();
  const [{ retryMs }] = (await once(product, 'offline')) as [{ retryMs: number }];
  assert.equal(retryMs, 200);
  await once(product, 'news');
  assert.equal(product.level, 22);
  product.stop();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(ears[1]!.destroyed, true);
  assert.equal(heard.length, 2);
});

test('the time of the track before is not taken for that of the track that plays', async (t) => {
  let ears: ServerResponse | null = null;
  let asked = '';
  const web = createServer((request, response) => {
    if (request.method === 'PUT') request.on('data', (data) => (asked += data)).on('end', () => response.end());
    else (ears = response).write('\n');
  }).listen(0, '127.0.0.1');
  await once(web, 'listening');
  const product = new WebProduct(`127.0.0.1:${(web.address() as AddressInfo).port}`);
  t.after(() => {
    product.stop();
    web.close();
    web.closeAllConnections();
  });
  const heard: string[] = [];
  product.on('news', (news) => heard.push(news.type === 'progress' ? `${news.item} ${news.state} ${news.position}` : news.type));
  product.start();
  await once(product, 'online');
  const say = async (...all: Array<[string, object]>) => {
    heard.length = 0;
    for (const [type, data] of all) ears!.write(`${JSON.stringify(said(type, data))}\n`);
    await new Promise((resolve) => setTimeout(resolve, 30));
    return [...heard];
  };
  const time = (playQueueItemId: string, position: number, state = 'play'): [string, object] => ['PROGRESS_INFORMATION', { state, position, playQueueItemId }];
  const track = (playQueueItemId: string): [string, object] => ['NOW_PLAYING_STORED_MUSIC', { name: 'So What', playQueueItemId }];
  assert.deepEqual(await say(time('a', 1), track('a'), time('a', 2), track('b'), time('a', 3), time('b', 0)), ['a play 1', 'track', 'a play 2', 'track', 'b play 0']);
  assert.deepEqual(await say(time('a', 3, 'stop')), ['a stop 3'], 'a stop is a stop');
  assert.deepEqual(await say(['SOURCE', {}], time('aux', 4)), ['source', 'aux play 4'], 'another source may have no track');
  // A step goes from the level it was given, also when the product still tells of one before.
  const volume = (level: number): [string, object] => ['VOLUME', { speaker: { level, range: { maximum: 90 } } }];
  await say(volume(20));
  await product.setLevel(40);
  await say(volume(30));
  await product.stepLevel(2);
  assert.equal(asked, '{"level":40}{"level":42}');
});

test('a queue goes in by parts, and is only taken out while it is still ours', async (t) => {
  const asked: string[] = [];
  const queue: string[] = [];
  const put: unknown[] = [];
  let next = 0;
  const web = createServer((request, response) => {
    let body = '';
    request.on('data', (data) => (body += data));
    request.on('end', () => {
      const { playQueueItem = [] } = body ? (JSON.parse(body) as { playQueueItem?: unknown[] }) : {};
      asked.push(`${request.method} ${playQueueItem.length}`);
      put.push(...playQueueItem);
      if (request.method === 'DELETE') queue.length = 0;
      const added = playQueueItem.map(() => `plid-${++next}`);
      queue.push(...added);
      response.end(JSON.stringify({ playQueue: { playQueueItem: (request.method === 'GET' ? queue : added).map((id) => ({ id })) } }));
    });
  }).listen(0, '127.0.0.1');
  await once(web, 'listening');
  t.after(() => {
    web.close();
    web.closeAllConnections();
  });
  const product = new WebProduct(`127.0.0.1:${(web.address() as AddressInfo).port}`);
  const first = { url: 'http://x/0.mp3', title: 'So What', artist: 'Miles Davis', image: 'http://x/0.jpg', duration: 561.6 };
  const ids = await product.setQueue([first, ...Array.from({ length: 29 }, (_, i) => ({ url: `http://x/${i + 1}.mp3`, title: `${i}` }))]);
  assert.deepEqual([ids.length, ids[0], ids[29]], [30, 'plid-1', 'plid-30']);
  assert.deepEqual(asked, ['DELETE 0', 'POST 25', 'POST 5']);
  assert.deepEqual(put[0], {
    behaviour: 'planned',
    track: { id: 'http://x/0.mp3', name: 'So What', artist: [{ id: 'Miles Davis', name: 'Miles Davis', nameNormalized: 'miles davis', image: [], dlna: { id: 'Miles Davis' } }], trackNumber: 0, duration: 562, dlna: { id: 'http://x/0.mp3', url: 'http://x/0.mp3' }, image: [{ url: 'http://x/0.jpg', size: 'large', mediatype: 'image/jpg' }] },
  });
  asked.length = 0;
  await product.clearQueue(['plid-99']);
  assert.deepEqual(asked, ['GET 0'], 'somebody else has filled it since');
  await product.clearQueue(ids);
  await product.clearQueue();
  assert.deepEqual(asked, ['GET 0', 'GET 0', 'DELETE 0', 'DELETE 0']);
});

test('an address can be a host, a host with a port or a URL', () => {
  assert.equal(new WebProduct('192.0.2.1').origin, ORIGIN);
  assert.equal(new WebProduct('192.0.2.1:81').origin, 'http://192.0.2.1:81');
  assert.equal(new WebProduct('http://192.0.2.1:81/BeoNotify/Notifications').origin, 'http://192.0.2.1:81');
});
