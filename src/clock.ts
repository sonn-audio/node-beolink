import { randomBytes } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';

// The products keep one clock, with PTP (IEEE 1588) on ports of their own. One of them, the master,
// gives the time; the presentation time of the audio is on that clock. We only follow, never lead.

const GROUP = '224.0.0.107';
const EVENT_PORT = 3319;
const GENERAL_PORT = 3320;

const SYNC = 0;
const DELAY_REQ = 1;
const FOLLOW_UP = 8;
const DELAY_RESP = 9;
const ANNOUNCE = 11;

/** The flags the products put in their own Delay_Req. With these the master also sends its Sync to us directly. */
const REQUEST_FLAGS = 0x1e00;

const SECOND = 1_000_000_000;
const MASTER_GONE = 8 * SECOND;
const WINDOW = 120 * SECOND;
const ENOUGH = 4;
/** How far apart two good clocks run, at most: 50 parts per million. */
const USUAL_SKEW = 50_000;
/** What is left of the noise in the best of rounds. */
const FLOOR = 50_000;
/** A round further off than this is another clock, not noise. */
const JUMP = 50_000_000;

export interface ClockState {
  /** The address of the product that gives the time. */
  master: string;
  /** The shortest way to the master and back, halved. The clock cannot be more wrong than this. */
  delayMs: number;
  /** How much the measurements still move around the line drawn through them. */
  jitterMs: number;
  /** How much faster the master's clock runs than ours, in parts per million. */
  skewPpm: number;
}

/** Translates between the clock of the products and ours (`process.hrtime.bigint()`). */
export interface Clock {
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly state: ClockState | null;
  /** The same moment on our clock, or null while the clock is not known yet. */
  toLocal(ptp: bigint): bigint | null;
  /** The other way around. */
  toPtp(local: bigint): bigint | null;
}

interface Round {
  /** Our time in the middle of the round. */
  at: bigint;
  /** Master minus ours, in nanoseconds. */
  offset: bigint;
  /** One way, in nanoseconds. */
  delay: number;
}

/** The line through the rounds: what the offset is now, and how it changes. */
interface Line {
  at: bigint;
  offset: bigint;
  perSecond: number;
  delay: number;
  jitter: number;
}

export function fitLine(rounds: readonly Round[]): Line | null {
  const last = rounds.at(-1);
  if (!last || rounds.length < ENOUGH) return null;
  const least = Math.min(...rounds.map((r) => r.delay));
  // A round that took longer than the quickest was held up somewhere, and is off by half of that at most.
  const points = rounds.map((r) => ({
    x: Number(r.at - last.at) / SECOND,
    y: Number(r.offset - last.offset),
    weight: 1 / (FLOOR ** 2 + (r.delay - least) ** 2),
  }));
  let w = 0;
  let wx = 0;
  let wy = 0;
  let wxx = 0;
  let wxy = 0;
  for (const { x, y, weight } of points) {
    w += weight;
    wx += weight * x;
    wy += weight * y;
    wxx += weight * x * x;
    wxy += weight * x * y;
  }
  // Over a short time noise looks like skew, so skew has to earn its place.
  const held = wxx + 1 / USUAL_SKEW ** 2;
  const perSecond = (w * wxy - wx * wy) / (w * held - wx * wx);
  const level = (wy - perSecond * wx) / w;
  const spread = points.reduce((sum, { x, y, weight }) => sum + weight * (y - level - perSecond * x) ** 2, 0) / w;
  return { at: last.at, offset: last.offset + BigInt(Math.round(level)), perSecond, delay: least, jitter: Math.sqrt(spread) };
}

const timestamp = (data: Buffer): bigint => BigInt(data.readUIntBE(34, 6)) * 1_000_000_000n + BigInt(data.readUInt32BE(40));

interface Master {
  address: string;
  id: string;
  rank: string;
  heard: bigint;
}

/** The following itself, without sockets: takes messages in, asks through `send`. */
export class Follower {
  private master: Master | null = null;
  private rounds: Round[] = [];
  private line: Line | null = null;
  private jumps = 0;
  private syncs = new Map<number, bigint>(); // sequence -> our time of the quickest copy
  private down: { value: bigint; at: bigint } | null = null; // master minus ours, short by the way here
  private up: { value: bigint; at: bigint } | null = null; // master minus ours, long by the way there
  private asked = new Map<number, bigint>();
  private sequence = 0;
  private readonly id = Buffer.concat([Buffer.from([0x02, 0x00, 0x00, 0xff, 0xfe]), randomBytes(3), Buffer.from([0, 1])]);

  constructor(private readonly send: (request: Buffer, address: string) => void) {}

  get state(): ClockState | null {
    if (!this.master || !this.line) return null;
    const { delay, jitter, perSecond } = this.line;
    return { master: this.master.address, delayMs: delay / 1e6, jitterMs: jitter / 1e6, skewPpm: perSecond / 1000 };
  }

  toLocal(ptp: bigint): bigint | null {
    const { line } = this;
    if (!line) return null;
    const near = ptp - line.offset;
    return near - BigInt(Math.round((Number(near - line.at) / SECOND) * line.perSecond));
  }

  toPtp(local: bigint): bigint | null {
    const { line } = this;
    if (!line) return null;
    const slope = line.perSecond / SECOND;
    return local + line.offset + BigInt(Math.round((Number(local - line.at) * slope) / (1 - slope)));
  }

  receive(data: Buffer, address: string, now: bigint): void {
    if (data.length < 44 || (data[1]! & 0x0f) !== 2 || data[4] !== 0) return;
    const type = data[0]! & 0x0f;
    const from = data.toString('hex', 20, 28);
    if (type === ANNOUNCE) {
      if (data.length >= 64) this.elect(data, address, from, now);
      return;
    }
    const { master } = this;
    if (!master || master.address !== address || master.id !== from) return;
    const sequence = data.readUInt16BE(30);
    if (type === SYNC) {
      master.heard = now;
      // It comes twice, to all and to us. The first to arrive had the shorter way.
      if (!this.syncs.has(sequence)) this.syncs.set(sequence, now);
      if (this.syncs.size > 8) this.syncs.delete(this.syncs.keys().next().value!);
    } else if (type === FOLLOW_UP) {
      const arrived = this.syncs.get(sequence);
      if (arrived === undefined) return;
      this.syncs.delete(sequence);
      this.closeRound();
      this.down = { value: timestamp(data) - arrived, at: arrived };
      this.ask(now);
    } else if (type === DELAY_RESP && data.length >= 54 && data.subarray(44, 54).equals(this.id)) {
      const left = this.asked.get(sequence);
      if (left === undefined) return;
      this.asked.delete(sequence);
      const value = timestamp(data) - left;
      if (!this.up || value < this.up.value) this.up = { value, at: left };
    }
  }

  /** Asks the master for the time. A few times a round, because one of them may be held up. */
  ask(now: bigint): void {
    if (!this.master) return;
    const request = Buffer.alloc(44);
    request[0] = 0x80 | DELAY_REQ;
    request[1] = 2;
    request.writeUInt16BE(request.length, 2);
    request.writeUInt16BE(REQUEST_FLAGS, 6);
    this.id.copy(request, 20);
    this.sequence = (this.sequence + 1) & 0xffff;
    request.writeUInt16BE(this.sequence, 30);
    request[32] = 1;
    request[33] = 0x7f;
    this.asked.set(this.sequence, now);
    if (this.asked.size > 16) this.asked.delete(this.asked.keys().next().value!);
    this.send(request, this.master.address);
  }

  private elect(data: Buffer, address: string, id: string, now: bigint): void {
    // Priority 1, class, accuracy, variance, priority 2, identity: the lowest leads (IEEE 1588).
    const rank = data.toString('hex', 47, 61);
    const { master } = this;
    if (master?.id === id && master.address === address) {
      master.heard = now;
      master.rank = rank;
      return;
    }
    if (master && now - master.heard < BigInt(MASTER_GONE) && rank >= master.rank) return;
    this.master = { address, id, rank, heard: now };
    this.restart();
  }

  private restart(): void {
    this.rounds = [];
    this.line = null;
    this.jumps = 0;
    this.syncs.clear();
    this.asked.clear();
    this.down = this.up = null;
  }

  private closeRound(): void {
    const { down, up } = this;
    this.down = this.up = null;
    if (!down || !up) return;
    const round: Round = { at: (down.at + up.at) / 2n, offset: (down.value + up.value) / 2n, delay: Number(up.value - down.value) / 2 };
    if (this.line) {
      const expected = this.line.offset + BigInt(Math.round((Number(round.at - this.line.at) / SECOND) * this.line.perSecond));
      if (Math.abs(Number(round.offset - expected)) > JUMP + Math.abs(round.delay)) {
        // Once is a hiccup. Three times in a row the master has set its clock.
        if (++this.jumps < 3) return;
        this.restart();
      }
    }
    this.jumps = 0;
    this.rounds.push(round);
    while (this.rounds[0]!.at < round.at - BigInt(WINDOW)) this.rounds.shift();
    this.line = fitLine(this.rounds) ?? this.line;
  }
}

/** Follows the clock of the products on the network interface with this address. */
export class PtpClock implements Clock {
  private sockets: Socket[] = [];
  private timer: NodeJS.Timeout | null = null;
  private readonly follower = new Follower((request, address) => {
    this.sockets[0]?.send(request, EVENT_PORT, address, () => undefined);
  });

  constructor(private readonly address: string) {}

  get state(): ClockState | null {
    return this.follower.state;
  }

  toLocal(ptp: bigint): bigint | null {
    return this.follower.toLocal(ptp);
  }

  toPtp(local: bigint): bigint | null {
    return this.follower.toPtp(local);
  }

  async start(): Promise<void> {
    if (this.sockets.length) return;
    try {
      for (const port of [EVENT_PORT, GENERAL_PORT]) this.sockets.push(await this.open(port));
    } catch (error) {
      await this.stop();
      throw error;
    }
    this.timer = setInterval(() => this.follower.ask(process.hrtime.bigint()), 250);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.all(this.sockets.splice(0).map((socket) => new Promise<void>((resolve) => socket.close(() => resolve()))));
  }

  private open(port: number): Promise<Socket> {
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('message', (data, from) => this.follower.receive(data, from.address, process.hrtime.bigint()));
    return new Promise((resolve, reject) => {
      const fail = (error: Error) => {
        socket.close();
        reject(error);
      };
      socket.once('error', fail);
      socket.bind(port, () => {
        try {
          socket.addMembership(GROUP, this.address);
          socket.setMulticastInterface(this.address);
        } catch (error) {
          fail(error as Error);
          return;
        }
        socket.off('error', fail);
        socket.on('error', () => undefined);
        resolve(socket);
      });
    });
  }
}
