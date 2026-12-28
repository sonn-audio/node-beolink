// The audio transport of the products that speak beocore.player.1: PCM over UDP, each packet with
// the moment it should sound on the shared PTP clock.

export const FPS_PORT = 1234;
export const FPS_FORMAT = { sampleRate: 44_100, channels: 2, bitDepth: 16 } as const;

const HEADER = 32;
const MAGIC = 0x1234;
// Both seen from a BeoSound Core with the same content; what sets them apart is not known.
const AUDIO_TYPES = new Set([0x00011100, 0x00012100]);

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
  if (data.length <= HEADER || data.readUInt16BE(0) !== MAGIC || !AUDIO_TYPES.has(data.readUInt32BE(4))) return null;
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
