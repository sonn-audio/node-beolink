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

/** Puts the packets of one stream in order: counts what is missing, drops what is double or late. */
export class FpsSequence {
  private last: number | null = null;

  get started(): boolean {
    return this.last !== null;
  }

  /** The number of packets missing before this one, or null when it should be dropped. */
  next(sequence: number): number | null {
    if (this.last === null) {
      this.last = sequence;
      return 0;
    }
    const step = (sequence - this.last) & 0xffff;
    if (step === 0 || step > 0x7fff) return null;
    this.last = sequence;
    return step - 1;
  }
}
