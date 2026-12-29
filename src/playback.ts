import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { connect, type Socket } from 'node:net';
import type { Connection, IncomingRequest } from './connection.js';
import { FPS_FORMAT, FPS_FRAMES, startPacket, writeFps } from './fps.js';
import type { Clock } from './clock.js';
import type { SourceEntry } from './source.js';
import { escapeXml, textOf } from './xml.js';

/** Seconds, for a track that has no length. The B&O app moves its progress bar only up to there. */
const UNKNOWN_DURATION = 1;
const FRAME = FPS_FORMAT.channels * (FPS_FORMAT.bitDepth / 8);
/** The packets kept for a product that misses one: about six seconds, as the products themselves do. */
const KEPT = 256;
/** How far the audio may be from where the packets before it left off. Further is a new start. */
const JUMP = 1_500_000n;
/** A television is off when it is invited, and asks for the audio once it is on: twenty seconds later at most. */
const JOIN_TIMEOUT = 30_000;
/** A listener closes its side three seconds after it stepped out. */
const LEAVE_TIMEOUT = 6000;

/** The keys of a product and of the app, by the code of the remote control. Letting go has one too, 7e. */
const KEYS: Record<number, PlaybackCommand> = { 0x1e: 'next', 0x1f: 'previous', 0x35: 'play', 0x36: 'pause' };

export type PlaybackCommand = 'play' | 'pause' | 'next' | 'previous';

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

/** A radio station, which the products show in their own way. */
export interface Station {
  station: string;
  /** What is on right now. */
  live?: string;
  image?: string;
}

interface PlaybackEvents {
  /** A product gets our audio from now on. */
  join: [jid: string];
  /** A product stopped listening. */
  leave: [jid: string];
  /** Someone pressed a key on a product that listens, or in the app. */
  command: [command: PlaybackCommand, jid: string];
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
  /** What went out last, by its sequence number, the oldest first. */
  readonly sent: Map<number, Buffer>;
}

interface Listener {
  readonly connection: Connection;
  /** Null once we have let it go. */
  stream: Stream | null;
}

const nanoseconds = (frames: number): bigint => BigInt(Math.round((frames / FPS_FORMAT.sampleRate) * 1e9));

/** Audio from one of our rooms to other products, with the room as leader. */
export class Playback extends EventEmitter<PlaybackEvents> {
  private readonly lastUsed = new Date().toISOString().replace('Z', '000');
  private readonly listening = new Map<string, Listener>();
  private readonly streams = new Map<string, Stream>();
  private readonly invited = new Set<string>();
  private readonly udp: UdpSocket;
  private rest = Buffer.alloc(0);
  /** Our time of the first frame since the last new start, and the frames sent since. */
  private origin: bigint | null = null;
  private frames = 0;
  private position = 0;
  private stopping: Promise<void> | null = null;
  private track: Track | Station | null = null;
  private paused = false;
  /** Every track is another item of the queue. */
  private item = 0;
  private seconds: number | null = null;
  private places: ReadonlyMap<string, string> = new Map();

  /** @internal Made by `Room.play`. */
  constructor(
    private readonly link: PlaybackLink,
    private readonly source: SourceEntry,
  ) {
    super();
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
    this.invited.add(jid);
    try {
      await connection.request(
        'set',
        `<ConnectRequest xmlns="beocore.player.1"><uniqueSourceId><source>${this.source.key}</source><jid>${escapeXml(this.link.jid)}</jid></uniqueSourceId></ConnectRequest>`,
      );
      await joined;
    } catch (error) {
      if (!this.listening.has(jid)) connection.done();
      throw error;
    } finally {
      clearTimeout(timer);
      this.invited.delete(jid);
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
    await this.stepOut(jid, listener);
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
   * new, and want the position every second. A product with a queue (`WebProduct.setQueue`) shows there what plays,
   * when `places` has the id of it in that queue, by the name of the product.
   */
  nowPlaying(track: Track | Station, position: number, places: ReadonlyMap<string, string> = new Map()): void {
    if (this.stopping) return;
    const before = this.track;
    const was: Partial<Track & Station> = before ?? {};
    const is: Partial<Track & Station> = track;
    const other = !before || (['title', 'artist', 'album', 'image', 'duration', 'station', 'live'] as const).some((key) => was[key] !== is[key]);
    const seconds = Math.max(0, Math.floor(position));
    const moved = [...this.listening.keys()].filter((jid) => other || this.places.get(jid) !== places.get(jid));
    this.places = places;
    if (other) {
      if (!before || was.title !== is.title || was.artist !== is.artist || was.station !== is.station) this.item++;
      this.track = { ...track };
    }
    this.notify(this.typeOf(track), 'playing', (jid) => this.described(track, jid), moved);
    const isLater = seconds !== this.seconds;
    this.seconds = seconds;
    this.notify('PROGRESS_INFORMATION', 'playing', (jid) => this.progress(jid), isLater ? undefined : moved);
  }

  /** Tells that it stands still, or goes on. It does nothing to the audio: write none, or silence. */
  setPaused(paused: boolean): void {
    if (this.stopping || paused === this.paused) return;
    this.paused = paused;
    this.notify('PROGRESS_INFORMATION', 'playing', (jid) => this.progress(jid));
    this.tell();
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
      `<item><source><identifier>${this.source.slot}</identifier><name>${escapeXml(this.source.name)}</name><sourceType><type>${this.source.type}</type></sourceType><category>3</category><inUse>1</inUse><profile></profile><sourceKey></sourceKey><linkable>1</linkable><productFriendlyName>${escapeXml(this.link.name)}</productFriendlyName>` +
      `<contentProtection><schemeList><item>NONE</item></schemeList></contentProtection><embeddedBinary><schemeList></schemeList></embeddedBinary><uniqueSourceId><source>${this.source.key}</source><jid>${jid}</jid></uniqueSourceId><recommendedIrMapping></recommendedIrMapping></source>` +
      `<lastUsed>${this.lastUsed}</lastUsed><state>${this.state}</state><listener>${this.whoListens()}</listener></item>`
    );
  }

  /** @internal Whether this product is still with us, if only to say goodbye. */
  has(jid: string): boolean {
    return this.listening.has(jid);
  }

  /** @internal Whether it plays the source with this key. */
  plays(key: string): boolean {
    return !this.stopping && this.source.key === key;
  }

  /** @internal Whether a Connect of this product is meant for this playback: it was invited, or asks again for what it has. */
  expects(jid: string, key: string): boolean {
    return this.invited.has(jid) || (!!this.listening.get(jid)?.stream && this.plays(key));
  }

  /** @internal Takes on a product that chose the source itself, with the stream it had from what it listened to before. */
  adopt(connection: Connection, id: string, stream: Stream | null): void {
    const { address } = connection;
    if (stream && !this.streams.has(address)) this.streams.set(address, stream);
    else if (stream) this.end(stream);
    this.answer(connection, { id, type: 'set', element: 'Connect', body: '' });
    // It may come from another source of this room, within the same session.
    this.tell();
  }

  /** @internal Gives up a product that goes on with something else of this room. Its stream goes along when no one else uses it. */
  handOver(jid: string): Stream | null {
    const listener = this.listening.get(jid);
    if (!listener) return null;
    this.listening.delete(jid);
    const { stream } = listener;
    const shared = !stream || [...this.listening.values()].some((other) => other.stream === stream);
    if (!shared) this.streams.delete(stream.address);
    this.emit('leave', jid);
    this.tell();
    return shared ? null : stream;
  }

  /** @internal The keys of a listener come as a message: thirteen bytes, with the code of the key in the fifth. */
  pressed(jid: string, body: string): void {
    if (!this.listening.get(jid)?.stream || !body.includes('beocore.tunnel.1')) return;
    const command = KEYS[Buffer.from(textOf(body, 'data') ?? '', 'base64')[4] ?? -1];
    if (command) this.emit('command', command, jid);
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
      connection.reply(id, `<_notification-subscribe xmlns="beocore.notifications.1"><FullStatus><status>${this.status(jid)}</status></FullStatus></_notification-subscribe>`);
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
      const { sequence } = stream;
      this.post(stream, writeFps({ sequence, presentationTime: at, position, pcm }));
      if (sequence === 0) this.post(stream, startPacket(1));
    }
  }

  private post(stream: Stream, packet: Buffer): void {
    this.udp.send(packet, this.link.audioPort, stream.address, () => undefined);
    stream.sent.delete(stream.sequence);
    stream.sent.set(stream.sequence, packet);
    if (stream.sent.size > KEPT) stream.sent.delete(stream.sent.keys().next().value!);
    stream.sequence = (stream.sequence + 1) & 0xffff;
  }

  /** @internal A product at this address misses packets. Without them its sound starts over. */
  again(address: string, sequences: number[]): void {
    const stream = this.streams.get(address);
    for (const sequence of new Set(sequences)) {
      const packet = stream?.sent.get(sequence);
      if (packet) this.udp.send(packet, this.link.audioPort, address, () => undefined);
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
    const stream = { address, socket, beat, sequence: 0, sent: new Map<number, Buffer>() };
    this.streams.set(address, stream);
    return stream;
  }

  private release(stream: Stream): void {
    if ([...this.listening.values()].some((other) => other.stream === stream)) return;
    this.streams.delete(stream.address);
    this.end(stream);
  }

  private end(stream: Stream): void {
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
  private async stepOut(jid: string, listener: Listener): Promise<void> {
    const url = `http://${listener.connection.address}:${this.link.webPort}/BeoZone/Zone/ActiveSources`;
    const signal = AbortSignal.timeout(LEAVE_TIMEOUT);
    try {
      const { activeSources } = (await (await fetch(url, { signal })).json()) as { activeSources?: { primaryJid?: string } };
      // It may play something else by now, which is not ours to stop.
      if (activeSources?.primaryJid !== this.link.jid) return;
      // Or something else of this room, which goes by the same name.
      if (this.listening.get(jid) !== listener) return;
      await (await fetch(`${url}/primaryExperience`, { method: 'DELETE', signal })).arrayBuffer();
    } catch {
      // Out of reach: it is dropped when it stays silent.
    }
  }

  /** Tells the listeners who listens now. */
  private tell(except?: string): void {
    const others = [...this.listening.keys()].filter((jid) => jid !== except);
    this.notify('SOURCE_EXPERIENCE_CHANGED', 'source', `<primaryExperience>${this.experience()}</primaryExperience>`, others);
  }

  private notify(type: string, kind: string, data: string | ((jid: string) => string), to: Iterable<string> = this.listening.keys()): void {
    for (const jid of to) {
      const told = typeof data === 'string' ? data : data(jid);
      this.listening.get(jid)?.connection.notify(`<_notification xmlns="beocore.notifications.1"><NOTIFICATION><type>${type}</type><kind>${kind}</kind><data>${told}</data></NOTIFICATION></_notification>`);
    }
  }

  private status(listener: string): string {
    const { jid } = this.link;
    const { track } = this;
    return (
      `<item><type>SOURCE</type><kind>source</kind><data><primary>${this.source.key}:${escapeXml(jid)}</primary><primaryJid>${escapeXml(jid)}</primaryJid><primaryExperience>${this.experience()}</primaryExperience></data></item>` +
      (track ? `<item><type>${this.typeOf(track)}</type><kind>playing</kind><data>${this.described(track, listener)}</data></item>` : '') +
      `<item><type>PROGRESS_INFORMATION</type><kind>playing</kind><data>${this.progress(listener)}</data></item>`
    );
  }

  private typeOf(track: Track | Station): string {
    return 'station' in track ? 'NOW_PLAYING_NET_RADIO' : 'NOW_PLAYING_STORED_MUSIC';
  }

  private described(track: Track | Station, listener: string): string {
    const { image } = track;
    const picture = image ? `<item><url>${escapeXml(image)}</url><size>large</size><mediatype>${/\.png(\?|$)/i.test(image) ? 'image/png' : 'image/jpg'}</mediatype></item>` : '';
    if ('station' in track) {
      const { station, live = '' } = track;
      return `<name>${escapeXml(station)}</name><genre></genre><country></country><languages></languages><image>${picture}</image><liveDescription>${escapeXml(live)}</liveDescription><stationId>station-${this.item}</stationId><playQueueItemId>beoradio</playQueueItemId>`;
    }
    // A BeoSound Shape drops a track without a duration, and the B&O app one that has 0.
    const { title, artist = '', album = '' } = track;
    const duration = track.duration || UNKNOWN_DURATION;
    return (
      `<name>${escapeXml(title)}</name><duration>${Math.round(duration)}</duration><trackId>${this.item}</trackId><trackImage>${picture}</trackImage>` +
      `<artist>${escapeXml(artist)}</artist><artistImage></artistImage><album>${escapeXml(album)}</album><albumImage></albumImage><genre></genre>${this.place(listener)}`
    );
  }

  private progress(listener: string): string {
    const at = this.seconds ?? Math.floor(this.position / FPS_FORMAT.sampleRate);
    const { duration }: Partial<Track> = this.track ?? {};
    return `<state>${this.state}</state><position>${at}</position>${duration ? `<totalDuration>${Math.round(duration)}</totalDuration>` : ''}<seekSupported>0</seekSupported>${this.track ? this.place(listener) : ''}`;
  }

  private get state(): string {
    return this.paused ? 'pause' : 'play';
  }

  private place(listener: string): string {
    return `<playQueueId>music</playQueueId><playQueueItemId>${escapeXml(this.places.get(listener) ?? `plid-${this.item}`)}</playQueueItemId>`;
  }

  private experience(): string {
    const jid = escapeXml(this.link.jid);
    return (
      `<source><id>${this.source.key}:${jid}</id><friendlyName>${escapeXml(this.source.name)}</friendlyName><sourceType><type>${this.source.type}</type></sourceType><category>${this.source.category}</category><inUse>1</inUse><profile></profile><linkable>1</linkable><recommendedIrMapping></recommendedIrMapping>` +
      `<contentProtection><schemeList><item>NONE</item></schemeList></contentProtection><embeddedBinary><schemeList></schemeList></embeddedBinary><product><jid>${jid}</jid><friendlyName>${escapeXml(this.link.name)}</friendlyName></product></source>` +
      `<lastUsed>${this.lastUsed}</lastUsed><state>${this.state}</state><listener>${this.whoListens()}</listener>`
    );
  }

  private whoListens(): string {
    return [...this.members, this.link.jid].map((one) => `<item>${escapeXml(one)}</item>`).join('');
  }
}
