// The audio transport of the products that speak beocore.player.1: PCM over UDP, each packet with
// the moment it should sound on the shared PTP clock.

export const FPS_PORT = 1234;
export const FPS_FORMAT = { sampleRate: 44_100, channels: 2, bitDepth: 16 } as const;

const HEADER = 32;
const MAGIC = 0x1234;
// The first half of the type tells audio from the rest. The second half differs from one stream to the next
// (0x1100, 0x2100 and 0x0900 so far, from the same product and with the same kind of audio).
const AUDIO = 0x0001;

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
  if (data.length <= HEADER || data.readUInt16BE(0) !== MAGIC || data.readUInt16BE(4) !== AUDIO) return null;
  return {
    sequence: data.readUInt16BE(2),
    presentationTime: data.readBigUInt64BE(8),
    position: data.readBigUInt64BE(24),
    pcm: data.subarray(HEADER),
  };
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
