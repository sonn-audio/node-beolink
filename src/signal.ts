/** What counts as sound: at least so loud, and gone when it has been quieter for so long. */
export interface Signal {
  /** Average level, in dB below full scale. */
  thresholdDb: number;
  holdMs: number;
}

/** How loud 16 bit samples are on average, in dB below full scale. */
export function rmsDb(pcm: Buffer): number {
  let sum = 0;
  for (let at = 0; at + 1 < pcm.length; at += 2) sum += (pcm.readInt16LE(at) / 32768) ** 2;
  return sum === 0 ? -Infinity : 10 * Math.log10((sum * 2) / pcm.length);
}

/** Tells whether there is a signal, from audio that comes in before its moment. A sound lasts until it was heard. */
export class SignalMeter {
  /** Null before the first audio. */
  present: boolean | null = null;
  private lastSound = 0n;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly signal: Signal,
    private readonly onChange: (present: boolean) => void,
  ) {}

  hear(pcm: Buffer, playAt: bigint | null): void {
    if (rmsDb(pcm) >= this.signal.thresholdDb) {
      this.lastSound = playAt ?? process.hrtime.bigint();
      this.timer ??= this.checkIn(this.signal.holdMs);
      this.tell(true);
    } else if (this.present === null) this.tell(false);
  }

  private checkIn(ms: number): NodeJS.Timeout {
    return setTimeout(() => {
      const left = this.signal.holdMs - Number(process.hrtime.bigint() - this.lastSound) / 1e6;
      this.timer = left > 0 ? this.checkIn(Math.ceil(left)) : null;
      if (!this.timer) this.tell(false);
    }, ms).unref();
  }

  private tell(present: boolean): void {
    if (present === this.present) return;
    this.present = present;
    this.onChange(present);
  }
}
