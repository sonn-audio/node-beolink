import assert from 'node:assert/strict';
import { test } from 'node:test';
import { farewell, plainJid } from './discovery.js';
import { A, decode, encode, PTR, SRV, TXT, type DnsRecord } from './dns.js';
import { FpsOrder, parseFps, startPacket } from './fps.js';
import { jidOf } from './product.js';
import { parseConfiguration, registrationRequest } from './registration.js';
import { entriesOf } from './source.js';
import { attribute, StanzaReader, textOf } from './xml.js';

const instance = ['1790.1179011.12345678@products.bang-olufsen.com', '_beocore', '_tcp', 'local'];

test('a product name with dots stays one label', () => {
  const records: DnsRecord[] = [
    { name: ['_beocore', '_tcp', 'local'], type: PTR, ttl: 120, target: instance },
    { name: instance, type: SRV, ttl: 120, port: 5222, target: ['BLC-12345678', 'local'] },
    { name: instance, type: TXT, ttl: 120, text: { name: 'Woonkamer', ver: 'a=b=' } },
    { name: ['BLC-12345678', 'local'], type: A, ttl: 120, address: '192.0.2.7' },
  ];
  const message = { id: 0, response: true, questions: [], records };
  assert.deepEqual(decode(encode(message)), message);
});

test('compressed names are read, and a name that points at itself is not', () => {
  const head = Buffer.from('000084000000000100000000', 'hex');
  const name = Buffer.from('\x08_beocore\x04_tcp\x05local\0', 'latin1');
  const target = Buffer.from('\x03a.b\xc0\x0c', 'latin1');
  const record = Buffer.concat([name, Buffer.from('000c000100000078', 'hex'), Buffer.from([0, target.length]), target]);
  const read = decode(Buffer.concat([head, record]))!.records[0]!;
  assert.deepEqual(read, { name: ['_beocore', '_tcp', 'local'], type: PTR, ttl: 120, target: ['a.b', '_beocore', '_tcp', 'local'] });
  assert.equal(decode(Buffer.concat([head, Buffer.from('c00c000c0001', 'hex')])), null);
});

test('stanzas come out whole, however the text is cut', () => {
  const text = `<?xml version="1.0"?><stream:stream from="a>b" to='c'>\n<iq id="1" type="get"><query/></iq> <message><body>é &amp; x</body></message></stream:stream>`;
  for (let size = 1; size < 40; size++) {
    const reader = new StanzaReader();
    const got = [];
    for (let i = 0; i < text.length; i += size) got.push(...reader.push(text.slice(i, i + size)));
    assert.deepEqual(got.map((s) => s.name), ['stream:stream', 'iq', 'message', '/stream:stream']);
    assert.equal(attribute(got[0]!.head, 'from'), 'a>b');
    assert.equal(textOf(got[2]!.body, 'body'), 'é & x');
  }
});

test('the entry in the shared configuration is ours alone', () => {
  const entry = registrationRequest('Insert', { product: { name: 'Eet & leef', serial: '12345678' }, revision: 7, renderDelayMs: 40 });
  assert.match(entry, /^<Insert xmlns="beocore\.configuration\.1"><config><item name="Devices#1"><item name="1790%2E1179011%2E12345678@products%2Ebang-olufsen%2Ecom">/);
  assert.equal(entry.match(/products%2Ebang/g)!.length, 1);
  assert.match(entry, /<item name="Name#1"><data>Eet &amp; leef<\/data><item name="_revision"><data>7<\/data><\/item><\/item>/);
  assert.match(entry, /<version>1<\/version><\/Insert>$/);
  assert.equal(entry.split('<item').length, entry.split('</item>').length);
  assert.throws(() => jidOf({ name: 'x', serial: '123' }));
});

test('audio packets are read and other packets are left alone', () => {
  const packet = Buffer.alloc(32 + 8);
  packet.writeUInt16BE(0x1234, 0);
  packet.writeUInt16BE(65535, 2);
  packet.writeUInt32BE(0x00012100, 4);
  packet.writeBigUInt64BE(8_240_000_000_123n, 8);
  packet.writeBigUInt64BE(24_081_633n, 24);
  packet.writeInt16LE(-2, 32);
  const read = parseFps(packet)!;
  assert.deepEqual([read.sequence, read.presentationTime, read.position, read.pcm.length, read.pcm.readInt16LE(0)], [65535, 8_240_000_000_123n, 24_081_633n, 8, -2]);
  // Seen from one product, all with audio.
  for (const stream of [0x00010900, 0x00011100, 0x00021100]) {
    packet.writeUInt32BE(stream, 4);
    assert.notEqual(parseFps(packet), null);
  }
  assert.equal(parseFps(startPacket(1)), null);
  packet.writeUInt16BE(0x4321, 0);
  assert.equal(parseFps(packet), null);
});

test('missing packets are counted past the turn of the counter, late ones dropped', async () => {
  const got: Array<[number, number]> = [];
  const asked: number[][] = [];
  const order = new FpsOrder(({ sequence }, missing) => got.push([sequence, missing]), (sequences) => asked.push(sequences));
  const push = (...sequences: number[]) => sequences.forEach((sequence) => order.push(sequence, { sequence, presentationTime: 0n, position: 0n, pcm: Buffer.alloc(4) }));
  push(65533, 65534, 1, 1, 65534, 2);
  // What is missing is asked for once, and the rest waits for it.
  assert.deepEqual([asked, got.splice(0)], [[[65535, 0]], [[65533, 0], [65534, 0]]]);
  push(0, 65535);
  assert.deepEqual(got.splice(0), [[65535, 0], [0, 0], [1, 0], [2, 0]]);
  // A packet without audio takes a number, and is not missed.
  order.push(3, null);
  push(4);
  assert.deepEqual(got.splice(0), [[4, 0]]);
  // It does not wait for ever, nor for a break.
  push(6, 9);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual([asked.slice(1), got.splice(0)], [[[5], [7, 8]], [[6, 1], [9, 2]]]);
  push(6, 100);
  assert.deepEqual([asked.length, got], [3, [[100, 90]]]);
});

test('a leader that counts from the start again is followed at once, what is late is not', () => {
  const got: number[] = [];
  const order = new FpsOrder(({ sequence }) => got.push(sequence), () => undefined);
  const push = (sequence: number, at: number) => order.push(sequence, { sequence, presentationTime: BigInt(at) * 7_000_000n, position: 0n, pcm: Buffer.alloc(4) });
  push(7000, 100);
  push(7001, 101);
  push(6990, 90);
  // Another station, after a while.
  push(0, 500);
  push(1, 501);
  push(7001, 101);
  push(2, 502);
  assert.deepEqual(got.splice(0), [7000, 7001, 0, 1, 7001, 2]);
  // Also when it starts at the number it was at.
  push(2, 900);
  push(2, 900);
  push(3, 901);
  assert.deepEqual(got, [2, 3]);
});

test('the shared configuration is read, with the revision of what is gone and of the list itself', () => {
  const product = { name: 'Eet & leef', serial: '12345678' };
  const entry = registrationRequest('Insert', { product, revision: 7, renderDelayMs: 40 });
  const devices = /<config>(.*)<\/item><\/config>/s.exec(entry)![1]!;
  const list = '<item name="_revision"><data>8</data></item></item></config>';
  const deleted = '<deleted><item name="Devices#1"><item name="x"><data>9</data></item></item></deleted>';
  const read = (after: string) => parseConfiguration(`<Subscribe><config>${devices}${list}${after}<version>1</version></Subscribe>`);
  assert.deepEqual([...read('').products], [[jidOf(product), { name: 'Eet & leef', renderDelayMs: 40, revision: 7, schemes: ['NONE'], sources: [] }]]);
  const sources = entriesOf([
    { id: 'hall-2', name: 'Turntable & more', kind: 'linein' },
    { id: 'stations', name: 'Radio', kind: 'radio' },
  ]);
  const offering = registrationRequest('Insert', { product, revision: 8, renderDelayMs: 40, schemes: ['NONE', 'PROPRIETARY'], sources });
  assert.deepEqual(parseConfiguration(offering).products.get(jidOf(product)), { name: 'Eet & leef', renderDelayMs: 40, revision: 8, schemes: ['NONE', 'PROPRIETARY'], sources });
  assert.deepEqual([read('').revision, read(deleted).revision, read(deleted).products.size], [8, 9, 1]);
  assert.deepEqual(parseConfiguration('<Subscribe><config></config></Subscribe>'), { revision: 0, products: new Map() });
});

test('a source has a plain id, and a room has radio and music once', () => {
  assert.throws(() => entriesOf([{ id: 'a:b', name: 'A', kind: 'linein' }]), /letters, digits and dashes/);
  assert.throws(() => entriesOf([{ id: 'a', name: 'A', kind: 'radio' }, { id: 'b', name: 'B', kind: 'radio' }]), /once/);
});

test('a product that goes takes back its service, not its address', () => {
  const name = ['x', 'local'];
  const left = farewell([
    { name, type: PTR, ttl: 120, target: name },
    { name, type: A, ttl: 120, address: '192.0.2.1' },
  ]);
  assert.deepEqual(left, [{ name, type: PTR, ttl: 0, target: name }]);
});

test('a product with a number behind its name is still that product', () => {
  const jid = '3051.1293042.11111111@products.bang-olufsen.com';
  assert.deepEqual([plainJid(jid), plainJid(`${jid} (2)`)], [jid, jid]);
});
