// The audio transport of the products that speak beocore.player.1: PCM over UDP, each packet with
// the moment it should sound on the shared PTP clock.

export const FPS_PORT = 1234;
export const FPS_FORMAT = { sampleRate: 44_100, channels: 2, bitDepth: 16 } as const;

const HEADER = 32;
const FRAME_BYTES = 4;
const MAGIC = 0x1234;
// Bytes 4 to 7 are not known. The first two were 1 and later 2 from the same product with the same kind of audio, the
// last two 0x1100, 0x2100 or 0x0900. So nothing is read from them: audio is what is longer than the header.
const STREAM = 0x0001_1100;

/** How much audio the products put in a packet. */
export const FPS_FRAMES = 1062;

export interface FpsPacket {
  sequence: number;
  /** When the first frame should sound: nanoseconds on the leader's PTP clock. */
  presentationTime: bigint;
  /** Position in the media, in nanoseconds. */
  position: bigint;
  /** Signed 16 bit little endian, stereo. */
  pcm: Buffer;
}

/** Null for a packet that carries no audio. */
export function parseFps(data: Buffer): FpsPacket | null {
  if (data.length <= HEADER || data.readUInt16BE(0) !== MAGIC) return null;
  return {
    sequence: data.readUInt16BE(2),
    presentationTime: data.readBigUInt64BE(8),
    position: data.readBigUInt64BE(24),
    pcm: data.subarray(HEADER),
  };
}

export function writeFps({ sequence, presentationTime, position, pcm }: FpsPacket): Buffer {
  const data = Buffer.alloc(HEADER + pcm.length);
  data.writeUInt16BE(MAGIC, 0);
  data.writeUInt16BE(sequence, 2);
  data.writeUInt32BE(STREAM, 4);
  data.writeBigUInt64BE(presentationTime, 8);
  data.fill(0xff, 16, 24);
  data.writeBigUInt64BE(position, 24);
  pcm.copy(data, HEADER);
  return data;
}

/** What a BeoSound Core sends right after the first audio of a stream. What it says is not known. */
export function startPacket(sequence: number): Buffer {
  const data = Buffer.alloc(16);
  data.writeUInt16BE(MAGIC, 0);
  data.writeUInt16BE(sequence, 2);
  data.writeUInt32BE(0x00020200, 4);
  return data;
}

const RATES = [44_100, 48_000, 32_000, 88_200, 96_000];

/** The rate of a stream, from how far apart the moments of two packets are that follow each other. Null when it cannot be told. */
export function rateOf(first: FpsPacket, second: FpsPacket): number | null {
  const between = Number(second.presentationTime - first.presentationTime);
  const rate = (first.pcm.length / FRAME_BYTES / between) * 1e9;
  return RATES.find((known) => Math.abs(rate / known - 1) < 0.005) ?? null;
}

/** The sequence number of a packet without audio, which takes one from the same count. Null for anything else. */
export function controlSequence(data: Buffer): number | null {
  return data.length === 16 && data.readUInt16BE(0) === MAGIC ? data.readUInt16BE(2) : null;
}

// A listener that misses packets asks for them again, on the port next to that of the audio.
const AGAIN = 0x1235;
/** More than this in a row is a break in the audio, not a packet that got lost. */
const MOST_AGAIN = 16;

export function writeAgain(sequences: number[]): Buffer {
  const data = Buffer.alloc(4 + 2 * sequences.length);
  data.writeUInt16BE(AGAIN, 0);
  data.writeUInt16BE(sequences.length, 2);
  sequences.forEach((sequence, i) => data.writeUInt16BE(sequence, 4 + 2 * i));
  return data;
}

/** The sequence numbers that are asked for, or null for something else. */
export function parseAgain(data: Buffer): number[] | null {
  if (data.length < 6 || data.readUInt16BE(0) !== AGAIN) return null;
  const count = data.readUInt16BE(2);
  if (data.length < 4 + 2 * count) return null;
  return Array.from({ length: count }, (_, i) => data.readUInt16BE(4 + 2 * i));
}

/** How long the packets after a missing one wait for it. They come much further ahead of their time. */
const AGAIN_WAIT = 50;

/** In nanoseconds, about the length of a packet. A packet that comes twice has the same moment. */
const ANEW = 10_000_000n;

/**
 * Puts the packets of one stream in order. What is missing is asked for again and waited for; what is double or too
 * late is dropped. A packet without audio is given as null: it only takes a number.
 */
export class FpsOrder {
  private last: number | null = null;
  /** The moment of the last one that was delivered. */
  private at: bigint | null = null;
  private readonly held = new Map<number, { packet: FpsPacket | null; until: number }>();
  private timer: NodeJS.Timeout | null = null;

  /** `deliver` gets the number of packets that stayed away before this one. */
  constructor(
    private readonly deliver: (packet: FpsPacket, missing: number) => void,
    private readonly ask: (sequences: number[]) => void,
  ) {}

  get started(): boolean {
    return this.last !== null;
  }

  push(sequence: number, packet: FpsPacket | null): void {
    this.last ??= (sequence - 1) & 0xffff;
    // A leader counts from the start again with other music, such as another station. What is late has an earlier moment.
    if (packet && this.at !== null && packet.presentationTime > this.at + ANEW && (this.step(sequence) === 0 || this.step(sequence) > 0x7fff)) {
      this.stop();
      this.last = (sequence - 1) & 0xffff;
    }
    const step = this.step(sequence);
    if (step === 0 || step > 0x7fff || this.held.has(sequence)) return;
    const furthest = Math.max(0, ...[...this.held.keys()].map((held) => this.step(held)));
    const gap = step - furthest - 1;
    this.held.set(sequence, { packet, until: performance.now() + (gap > MOST_AGAIN ? 0 : AGAIN_WAIT) });
    if (gap > 0 && gap <= MOST_AGAIN) this.ask(Array.from({ length: gap }, (_, i) => (this.last! + furthest + 1 + i) & 0xffff));
    this.release();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.held.clear();
  }

  private step(sequence: number): number {
    return (sequence - this.last!) & 0xffff;
  }

  private release(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    while (this.held.size) {
      const next = [...this.held.keys()].reduce((a, b) => (this.step(a) < this.step(b) ? a : b));
      const { packet, until } = this.held.get(next)!;
      const missing = this.step(next) - 1;
      const wait = until - performance.now();
      if (missing && wait > 0) {
        this.timer = setTimeout(() => this.release(), wait);
        return;
      }
      this.held.delete(next);
      this.last = next;
      if (!packet) continue;
      this.at = packet.presentationTime;
      this.deliver(packet, missing);
    }
  }
}
