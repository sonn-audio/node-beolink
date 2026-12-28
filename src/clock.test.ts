import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Follower } from './clock.js';

const MS = 1_000_000;

/** A repeatable stand-in for chance. */
function dice(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
}

/** A master on a network that holds messages up, seen from a clock that runs `skew` ppm slower. */
class House {
  now = 1_000 * MS;
  readonly asks: Buffer[] = [];
  readonly follower = new Follower((request) => this.asks.push(Buffer.from(request)));
  private sequence = 0;

  constructor(
    public ahead: bigint,
    private readonly skew: number,
    private readonly hold: () => number,
  ) {}

  time(local: number): bigint {
    return BigInt(Math.round(local * (1 + this.skew / 1e6))) + this.ahead;
  }

  message(type: number, master: number, at = 0n, sequence = 0, to?: Buffer): Buffer {
    const data = Buffer.alloc(type === 11 ? 64 : type === 9 ? 54 : 44);
    data[0] = 0x80 | type;
    data[1] = 2;
    data.writeUInt8(master, 27);
    data.writeUInt16BE(sequence, 30);
    data.writeUIntBE(Number(at / 1_000_000_000n), 34, 6);
    data.writeUInt32BE(Number(at % 1_000_000_000n), 40);
    if (type === 11) data.writeUInt8(master, 60);
    to?.copy(data, 44, 20, 30);
    return data;
  }

  announce(master: number): void {
    this.follower.receive(this.message(11, master), `192.0.2.${master}`, BigInt(this.now));
  }

  /** One second: a Sync, its Follow_Up, and three questions with their answers. */
  round(master = 1): void {
    const address = `192.0.2.${master}`;
    const sequence = ++this.sequence & 0xffff;
    const left = this.time(this.now);
    const way = this.hold();
    this.follower.receive(this.message(0, master, left, sequence), address, BigInt(Math.round(this.now + way)));
    this.follower.receive(this.message(8, master, left, sequence), address, BigInt(Math.round(this.now + way + 0.2 * MS)));
    for (let i = 1; i <= 3; i++) {
      const asked = this.now + way + i * 20 * MS;
      this.asks.length = 0;
      this.follower.ask(BigInt(Math.round(asked)));
      const request = this.asks[0];
      if (!request) continue;
      const answer = this.message(9, master, this.time(asked + this.hold()), request.readUInt16BE(30), request);
      this.follower.receive(answer, address, BigInt(Math.round(asked + 10 * MS)));
    }
    this.now += 1_000 * MS;
  }

  /** How far off our idea of a moment two seconds from now is, in milliseconds. */
  error(): number {
    const moment = this.now + 2_000 * MS;
    const local = this.follower.toLocal(this.time(moment));
    assert.notEqual(local, null);
    return (Number(local) - moment) / MS;
  }
}

test('the time is found through a restless network and a clock that runs off', () => {
  const chance = dice(7);
  // Mostly 2 to 3 ms, now and then up to 40 more: a busy wireless network.
  const house = new House(1_700_000_000_000_000_000n, 40, () => (2 + chance() + (chance() < 0.2 ? chance() * 40 : 0)) * MS);
  house.announce(1);
  assert.equal(house.follower.toLocal(5n), null);
  let worst = 0;
  for (let second = 0; second < 180; second++) {
    house.round();
    if (second > 20) worst = Math.max(worst, Math.abs(house.error()));
  }
  assert.ok(worst < 0.5, `off by ${worst} ms`);
  const state = house.follower.state!;
  assert.equal(state.master, '192.0.2.1');
  assert.ok(Math.abs(state.skewPpm - 40) < 5, `skew ${state.skewPpm}`);
});

test('a master that sets its clock is followed, a single strange round is not', () => {
  const house = new House(0n, 0, () => MS);
  house.announce(1);
  for (let i = 0; i < 10; i++) house.round();
  house.ahead = 900n * BigInt(MS);
  house.round();
  house.ahead = 0n;
  house.round();
  assert.ok(Math.abs(house.error()) < 0.1);
  house.ahead = 900n * BigInt(MS);
  for (let i = 0; i < 9; i++) house.round();
  assert.ok(Math.abs(house.error()) < 0.1);
});

test('the best clock leads, and another takes over when it is gone', () => {
  const house = new House(0n, 0, () => MS);
  const master = () => house.follower.state?.master;
  house.announce(2);
  for (let i = 0; i < 6; i++) house.round(2);
  assert.equal(master(), '192.0.2.2');
  house.announce(3);
  assert.equal(master(), '192.0.2.2');
  house.announce(1);
  assert.equal(master(), undefined);
  for (let i = 0; i < 6; i++) house.round(1);
  assert.equal(master(), '192.0.2.1');
  house.now += 9_000 * MS;
  house.announce(3);
  for (let i = 0; i < 6; i++) house.round(3);
  assert.equal(master(), '192.0.2.3');
});

test('a moment goes to the clock of the products and back', () => {
  const house = new House(700n * BigInt(MS), 80, () => MS);
  assert.equal(house.follower.toPtp(0n), null);
  house.announce(1);
  for (let i = 0; i < 20; i++) house.round();
  for (const ahead of [0, 2_000, 60_000]) {
    const local = BigInt(Math.round(house.now + ahead * MS));
    const back = house.follower.toLocal(house.follower.toPtp(local)!)!;
    assert.ok(back - local < 1_000n && local - back < 1_000n, `${back - local} ns off`);
  }
});
