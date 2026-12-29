import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { connect, type Socket } from 'node:net';
import type { Connection, IncomingRequest } from './connection.js';
import { FPS_FORMAT, FPS_FRAMES, startPacket, writeFps } from './fps.js';
import type { Clock } from './clock.js';
import { escapeXml } from './xml.js';

const FRAME = FPS_FORMAT.channels * (FPS_FORMAT.bitDepth / 8);
/** How far the audio may be from where the packets before it left off. Further is a new start. */
const JUMP = 20_000_000n;
/** A television is off when it is invited, and asks for the audio once it is on: twenty seconds later at most. */
const JOIN_TIMEOUT = 30_000;
/** A listener closes its side three seconds after it stepped out. */
const LEAVE_TIMEOUT = 6000;

export interface PlaybackOptions {
  /** What the products show as the source. */
  source?: string;
}

/** What plays, as the products show it. */
export interface Track {
  title: string;
  artist?: string;
  album?: string;
  /** Address of a picture, which the products and the B&O app fetch themselves. */
  image?: string;
  /** In seconds. Leave it out for what has no end, such as radio. */
  duration?: number;
}

interface PlaybackEvents {
  /** A product gets our audio from now on. */
  join: [jid: string];
  /** A product stopped listening. */
  leave: [jid: string];
  end: [];
}

/** @internal What a playback needs from the room it plays from. */
export interface PlaybackLink {
  readonly jid: string;
  readonly name: string;
  readonly clock: Clock;
  readonly audioPort: number;
  readonly webPort: number;
  connect(jid: string): Promise<Connection>;
}

/** The audio goes to an address, however many of the listeners live there. */
interface Stream {
  readonly address: string;
  readonly socket: Socket;
  readonly beat: NodeJS.Timeout;
  sequence: number;
}

interface Listener {
  readonly connection: Connection;
  /** Null once we have let it go. */
  stream: Stream | null;
}

const nanoseconds = (frames: number): bigint => BigInt(Math.round((frames / FPS_FORMAT.sampleRate) * 1e9));

/** Audio from one of our rooms to other products, with the room as leader. */
export class Playback extends EventEmitter<PlaybackEvents> {
  private readonly source: string;
  private readonly lastUsed = new Date().toISOString().replace('Z', '000');
  private readonly listening = new Map<string, Listener>();
  private readonly streams = new Map<string, Stream>();
  private readonly udp: UdpSocket;
  private rest = Buffer.alloc(0);
  /** Our time of the first frame since the last new start, and the frames sent since. */
  private origin: bigint | null = null;
  private frames = 0;
  private position = 0;
  private stopping: Promise<void> | null = null;
  private track: Track | null = null;
  /** Every track is another item of the queue. */
  private item = 0;
  private seconds: number | null = null;

  /** @internal Made by `Room.play`. */
  constructor(
    private readonly link: PlaybackLink,
    options: PlaybackOptions,
  ) {
    super();
    this.source = options.source ?? link.name;
    this.udp = createSocket('udp4');
    this.udp.on('error', () => undefined);
  }

  /** The products that get our audio. */
  get members(): string[] {
    return [...this.listening].filter(([, { stream }]) => stream).map(([jid]) => jid);
  }

  /** Asks a product to play along. Resolves once it gets our audio. */
  async invite(jid: string): Promise<void> {
    if (this.stopping) throw new Error('the playback has stopped');
    if (this.listening.get(jid)?.stream) return;
    // Without the clock no packet can say when it should sound.
    if (this.link.clock.toPtp(process.hrtime.bigint()) === null) throw new Error('the clock of the products is not known yet');
    const connection = await this.link.connect(jid);
    let settle = (_error?: Error): void => undefined;
    const joined = new Promise<void>((resolve, reject) => (settle = (error) => (error ? reject(error) : resolve())));
    joined.catch(() => undefined); // may fail before it is waited for
    const onJoin = (who: string) => who === jid && settle();
    const onEnd = () => settle(new Error('the playback has stopped'));
    const onClose = () => settle(new Error(`${jid} closed the connection`));
    const timer = setTimeout(() => settle(new Error(`${jid} did not ask for the audio`)), JOIN_TIMEOUT);
    this.on('join', onJoin);
    this.on('end', onEnd);
    connection.on('close', onClose);
    try {
      await connection.request(
        'set',
        `<ConnectRequest xmlns="beocore.player.1"><uniqueSourceId><source>music</source><jid>${escapeXml(this.link.jid)}</jid></uniqueSourceId></ConnectRequest>`,
      );
      await joined;
    } catch (error) {
      if (!this.listening.has(jid)) connection.done();
      throw error;
    } finally {
      clearTimeout(timer);
      this.off('join', onJoin);
      this.off('end', onEnd);
      connection.off('close', onClose);
    }
  }

  /** Lets a product go. Resolves when it has closed its side. */
  async dismiss(jid: string): Promise<void> {
    const listener = this.listening.get(jid);
    if (!listener) return;
    const { stream } = listener;
    listener.stream = null;
    if (stream) this.release(stream);
    const gone = new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.off('leave', onLeave);
        resolve();
      };
      const onLeave = (who: string) => who === jid && done();
      const timer = setTimeout(() => {
        this.drop(jid, listener.connection);
        done();
      }, LEAVE_TIMEOUT);
      this.on('leave', onLeave);
    });
    this.tell();
    await this.stepOut(listener.connection.address);
    await gone;
  }

  /**
   * Audio to send: 44.1 kHz, 16 bit, stereo, little endian, in pieces of any size.
   * `playAt` is when its first frame should sound, on `process.hrtime.bigint()`. The products want it about two seconds early.
   */
  write(pcm: Buffer, playAt: bigint): void {
    if (this.stopping) return;
    const expected = this.origin === null ? null : this.origin + nanoseconds(this.frames + this.rest.length / FRAME);
    if (expected === null || playAt - expected > JUMP || expected - playAt > JUMP) {
      this.rest = Buffer.alloc(0);
      this.origin = playAt;
      this.frames = 0;
    }
    const audio = this.rest.length ? Buffer.concat([this.rest, pcm]) : pcm;
    const size = FPS_FRAMES * FRAME;
    let at = 0;
    for (; at + size <= audio.length; at += size) this.send(audio.subarray(at, at + size));
    this.rest = Buffer.from(audio.subarray(at));
  }

  /**
   * Tells what plays and how far it is, in seconds. Call it as often as you like: the products only hear what is
   * new, and want the position every second.
   */
  nowPlaying(track: Track, position: number): void {
    if (this.stopping) return;
    const before = this.track;
    const other = !before || (['title', 'artist', 'album', 'image', 'duration'] as const).some((key) => before[key] !== track[key]);
    const seconds = Math.max(0, Math.floor(position));
    if (other) {
      if (before?.title !== track.title || before.artist !== track.artist) this.item++;
      this.track = { ...track };
      this.notify('NOW_PLAYING_STORED_MUSIC', 'playing', this.described());
    }
    if (!other && seconds === this.seconds) return;
    this.seconds = seconds;
    this.notify('PROGRESS_INFORMATION', 'playing', this.progress());
  }

  /** Lets everyone go and ends. */
  stop(): Promise<void> {
    return (this.stopping ??= (async () => {
      await Promise.all([...this.listening.keys()].map((jid) => this.dismiss(jid)));
      this.udp.close();
      this.emit('end');
    })());
  }

  /** @internal What plays, for a product that looks for something to join. */
  offer(): string {
    if (this.stopping) return '';
    const jid = escapeXml(this.link.jid);
    return (
      `<item><source><identifier>TP1</identifier><name>${escapeXml(this.source)}</name><sourceType><type>MUSIC</type></sourceType><category>3</category><inUse>1</inUse><profile></profile><sourceKey></sourceKey><linkable>1</linkable><productFriendlyName>${escapeXml(this.link.name)}</productFriendlyName>` +
      `<contentProtection><schemeList><item>NONE</item></schemeList></contentProtection><embeddedBinary><schemeList></schemeList></embeddedBinary><uniqueSourceId><source>music</source><jid>${jid}</jid></uniqueSourceId><recommendedIrMapping></recommendedIrMapping></source>` +
      `<lastUsed>${this.lastUsed}</lastUsed><state>play</state><listener>${this.whoListens()}</listener></item>`
    );
  }

  /** @internal The questions only a leader gets. False for the others. */
  answer(connection: Connection, { id, element }: IncomingRequest): boolean {
    const jid = connection.remote;
    if (!jid) return false;
    if (element === 'Connect') {
      if (this.stopping) return false;
      const known = this.listening.get(jid);
      const stream = known?.stream ?? this.open(connection.address);
      this.listening.set(jid, { connection, stream });
      connection.reply(id, `<Connect xmlns="beocore.player.1"><connectionId>${escapeXml(jid)}</connectionId></Connect>`);
      if (!known?.stream) {
        this.emit('join', jid);
        this.tell(jid);
      }
      return true;
    }
    if (!this.listening.has(jid)) return false;
    if (element === '_notification-subscribe') {
      connection.reply(id, `<_notification-subscribe xmlns="beocore.notifications.1"><FullStatus><status>${this.status()}</status></FullStatus></_notification-subscribe>`);
      return true;
    }
    if (element === 'Disconnect') {
      connection.reply(id, '<Disconnect xmlns="beocore.player.1"></Disconnect>');
      this.drop(jid);
      return true;
    }
    return false;
  }

  /** @internal */
  closed(connection: Connection): void {
    if (connection.remote) this.drop(connection.remote, connection);
  }

  private send(pcm: Buffer): void {
    const at = this.link.clock.toPtp(this.origin! + nanoseconds(this.frames));
    const position = nanoseconds(this.position);
    this.frames += FPS_FRAMES;
    this.position += FPS_FRAMES;
    if (at === null) return;
    for (const stream of this.streams.values()) {
      this.udp.send(writeFps({ sequence: stream.sequence, presentationTime: at, position, pcm }), this.link.audioPort, stream.address, () => undefined);
      stream.sequence = (stream.sequence + 1) & 0xffff;
      if (stream.sequence === 1) {
        this.udp.send(startPacket(1), this.link.audioPort, stream.address, () => undefined);
        stream.sequence = 2;
      }
    }
  }

  private open(address: string): Stream {
    const existing = this.streams.get(address);
    if (existing) return existing;
    const socket = connect(this.link.audioPort, address);
    socket.on('error', () => undefined);
    socket.resume();
    const beat = setInterval(() => socket.writable && socket.write('\n'), 1000);
    socket.once('connect', () => socket.write('\n'));
    const stream = { address, socket, beat, sequence: 0 };
    this.streams.set(address, stream);
    return stream;
  }

  private release(stream: Stream): void {
    if ([...this.listening.values()].some((other) => other.stream === stream)) return;
    this.streams.delete(stream.address);
    clearInterval(stream.beat);
    stream.socket.end();
    setTimeout(() => stream.socket.destroy(), 500).unref();
  }

  private drop(jid: string, connection?: Connection): void {
    const listener = this.listening.get(jid);
    if (!listener || (connection && listener.connection !== connection)) return;
    this.listening.delete(jid);
    if (listener.stream) this.release(listener.stream);
    this.emit('leave', jid);
    this.tell();
  }

  /**
   * Has a product leave the session, over its own web interface. That it is no longer among the listeners does
   * not make it go, and nor does the end of the audio.
   */
  private async stepOut(address: string): Promise<void> {
    const url = `http://${address}:${this.link.webPort}/BeoZone/Zone/ActiveSources`;
    const signal = AbortSignal.timeout(LEAVE_TIMEOUT);
    try {
      const { activeSources } = (await (await fetch(url, { signal })).json()) as { activeSources?: { primaryJid?: string } };
      // It may play something else by now, which is not ours to stop.
      if (activeSources?.primaryJid !== this.link.jid) return;
      await (await fetch(`${url}/primaryExperience`, { method: 'DELETE', signal })).arrayBuffer();
    } catch {
      // Out of reach: it is dropped when it stays silent.
    }
  }

  /** Tells the listeners who listens now. */
  private tell(except?: string): void {
    this.notify('SOURCE_EXPERIENCE_CHANGED', 'source', `<primaryExperience>${this.experience()}</primaryExperience>`, except);
  }

  private notify(type: string, kind: string, data: string, except?: string): void {
    const body = `<_notification xmlns="beocore.notifications.1"><NOTIFICATION><type>${type}</type><kind>${kind}</kind><data>${data}</data></NOTIFICATION></_notification>`;
    for (const [jid, { connection }] of this.listening) if (jid !== except) connection.notify(body);
  }

  private status(): string {
    const { jid } = this.link;
    return (
      `<item><type>SOURCE</type><kind>source</kind><data><primary>music:${escapeXml(jid)}</primary><primaryJid>${escapeXml(jid)}</primaryJid><primaryExperience>${this.experience()}</primaryExperience></data></item>` +
      (this.track ? `<item><type>NOW_PLAYING_STORED_MUSIC</type><kind>playing</kind><data>${this.described()}</data></item>` : '') +
      `<item><type>PROGRESS_INFORMATION</type><kind>playing</kind><data>${this.progress()}</data></item>`
    );
  }

  private described(): string {
    const { title, artist = '', album = '', image, duration } = this.track!;
    const picture = image ? `<item><url>${escapeXml(image)}</url><size>large</size><mediatype>${/\.png(\?|$)/i.test(image) ? 'image/png' : 'image/jpg'}</mediatype></item>` : '';
    return (
      `<name>${escapeXml(title)}</name>${duration ? `<duration>${Math.round(duration)}</duration>` : ''}<trackId>${this.item}</trackId><trackImage>${picture}</trackImage>` +
      `<artist>${escapeXml(artist)}</artist><artistImage></artistImage><album>${escapeXml(album)}</album><albumImage></albumImage><genre></genre>${this.place()}`
    );
  }

  private progress(): string {
    const at = this.seconds ?? Math.floor(this.position / FPS_FORMAT.sampleRate);
    const { duration } = this.track ?? {};
    return `<state>play</state><position>${at}</position>${duration ? `<totalDuration>${Math.round(duration)}</totalDuration>` : ''}<seekSupported>0</seekSupported>${this.track ? this.place() : ''}`;
  }

  private place(): string {
    return `<playQueueId>music</playQueueId><playQueueItemId>plid-${this.item}</playQueueItemId>`;
  }

  private experience(): string {
    const jid = escapeXml(this.link.jid);
    return (
      `<source><id>music:${jid}</id><friendlyName>${escapeXml(this.source)}</friendlyName><sourceType><type>MUSIC</type></sourceType><category>MUSIC</category><inUse>1</inUse><profile></profile><linkable>1</linkable><recommendedIrMapping></recommendedIrMapping>` +
      `<contentProtection><schemeList><item>NONE</item></schemeList></contentProtection><embeddedBinary><schemeList></schemeList></embeddedBinary><product><jid>${jid}</jid><friendlyName>${escapeXml(this.link.name)}</friendlyName></product></source>` +
      `<lastUsed>${this.lastUsed}</lastUsed><state>play</state><listener>${this.whoListens()}</listener>`
    );
  }

  private whoListens(): string {
    return [...this.members, this.link.jid].map((one) => `<item>${escapeXml(one)}</item>`).join('');
  }
}
