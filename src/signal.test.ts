import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SignalMeter, rmsDb } from './signal.js';

const pcm = (value: number): Buffer => {
  const out = Buffer.alloc(400);
  for (let at = 0; at < out.length; at += 2) out.writeInt16LE(value, at);
  return out;
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('the level is the average of the samples below full scale', () => {
  assert.equal(rmsDb(pcm(0)), -Infinity);
  assert.equal(Math.round(rmsDb(pcm(-32768))), 0);
  assert.equal(Math.round(rmsDb(pcm(184))), -45);
});

test('a signal begins with a sound, and ends when it was quiet too long after that sound was heard', async () => {
  const told: boolean[] = [];
  const meter = new SignalMeter({ thresholdDb: -45, holdMs: 100 }, (present) => told.push(present));
  meter.hear(pcm(10), null);
  meter.hear(pcm(10), null);
  assert.deepEqual(told, [false]);
  meter.hear(pcm(1000), process.hrtime.bigint() + 200_000_000n);
  meter.hear(pcm(10), null);
  await wait(200);
  assert.deepEqual(told, [false, true]);
  await wait(250);
  assert.deepEqual(told, [false, true, false]);
  meter.hear(pcm(1000), null);
  assert.deepEqual(told, [false, true, false, true]);
});
