import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import type { Clock } from './clock.js';
import type { Connection, IncomingRequest } from './connection.js';
import { FPS_FORMAT, FpsOrder, rateOf, type FpsPacket } from './fps.js';
import { Playback, type PlaybackOptions } from './playback.js';
import { hostOf, jidOf, type Product } from './product.js';
import { CONFIGURATION_REQUEST, parseConfiguration, registrationRequest } from './registration.js';
import { SignalMeter, type Signal } from './signal.js';
import { entriesOf, entryOf, type Source, type SourceEntry } from './source.js';
import { escapeXml, textOf, unescapeXml } from './xml.js';

// What the products of this generation state, in line with the `ver` we announce.
const FEATURES = ['jid\\20escaping', 'beocore.player.1', 'beocore.tunnel.1', 'beocore.product.1', 'beocore.configuration.1', 'beocore.notifications.1'];

/**
 * A product sends a source only to who states the label it carries. What comes is the same plain audio for each: the
 * inputs of a television have DECIMATE, the line input of a product PROPRIETARY. The streaming services have that one
 * too and are left as they are, so it is stated for the line input alone.
 */
const LINE_IN = 'linein';
const LABELS = ['NONE', 'DECIMATE'];
const SCHEMES = [...LABELS, 'PROPRIETARY'];

/** Half a second of packets without two in a row: then it is taken to be the usual rate. */
const MOST_WAITING = 20;

/** A product waits this long at most for the source it chose. */
const CHOICE_TIMEOUT = 6000;

export interface Session {
  /** The product that plays. */
  leader: string;
  /** Its address. */
  address: string;
  /** What it plays from, such as `beoradio` or `music`. */
  source: string;
}

export interface AudioChunk extends FpsPacket {
  /** Packets that went missing right before this one, and did not come when they were asked for again. */
  missing: number;
  /** When the first frame should sound on our own clock, `process.hrtime.bigint()`. Null while the clock is not known. */
  playAt: bigint | null;
  /** Frames a second: that of what the product plays, so it can change from one source to the next. */
  sampleRate: number;
}

export interface Volume {
  level: number;
  muted: boolean;
}

/** A product chose one of the sources of the room by itself. It waits until one of the two is called. */
export interface Choice {
  jid: string;
  source: Source;
  /** What plays from this source already. */
  playing: Playback[];
  /** Plays to the product: something of its own, or along with one of `playing`. Throws when the product no longer waits. */
  play(along?: Playback): Playback;
  refuse(): void;
}

interface RoomEvents {
  session: [Session];
  audio: [AudioChunk];
  /** Whether something sounds, for a room with a `signal`. At the first audio, and whenever it changes. */
  signal: [boolean];
  /** The leader stands still, or goes on. In between there is no audio. */
  paused: [boolean];
  /** `dismissed` when someone took the room out, at the product or in the app, while the product plays on. */
  end: [{ dismissed: boolean }];
  /** The leader turned us away. */
  refused: [Error];
  /** Refused at once when no one listens to this. */
  choose: [Choice];
  /** What the leader tells about its source and what plays, as XML. */
  notification: [string];
  /** A question we do not know. */
  unhandled: [IncomingRequest];
}

interface Current extends Session {
  connection: Connection;
  id: string | null;
  order: FpsOrder;
  sampleRate: number | null;
  /** The first packets wait for two in a row: only the time between those tells the rate. */
  first: AudioChunk[];
  last: FpsPacket | null;
  /** The leader has named us among its listeners. */
  listed: boolean;
  /** A leader that pauses sends its audio on, and only says so. */
  paused: boolean;
  /** Audio can come in before the leader has confirmed the session. */
  early: AudioChunk[];
  meter: SignalMeter | null;
}

export interface RoomOptions {
  /** Whether other products can play to this room. The default is true; a room that only plays to others turns them away. */
  listens?: boolean;
  /** The name of the source the room offers in the shared configuration. Without it others see a room without sources. */
  source?: string;
  /** What the other products can choose by themselves, in this order. Instead of `source`. */
  sources?: Source[];
}

/** @internal */
export interface RoomLink {
  connect(jid: string, from: string): Promise<Connection>;
  keeper(): string | undefined;
  products(): string[];
  isOurs(jid: string): boolean;
  /** Asks a leader for packets that went missing. */
  again(address: string, sequences: number[]): void;
  readonly clock: Clock;
  readonly audioPort: number;
  readonly webPort: number;
}

export class Room extends EventEmitter<RoomEvents> {
  readonly jid: string;
  /** What we answer when a product asks for our volume. */
  volume: Volume = { level: 0, muted: false };
  /** For a source that is there without a sound too, such as a turntable: audio then only comes while something sounds. Read when a session begins. */
  signal: Signal | null = null;
  private current: Current | null = null;
  private readonly playbacks = new Set<Playback>();
  private sources: SourceEntry[];
  /** The same, as they were given. */
  private offered: Source[] | undefined;
  private readonly choices = new Map<string, () => void>();
  /** The products that have nothing open for us from an earlier life. */
  private readonly settled = new Set<string>();

  /** @internal Made by `Beolink.addRoom`. */
  constructor(
    readonly product: Product,
    private readonly link: RoomLink,
    private readonly renderDelayMs: number,
    private readonly options: RoomOptions = {},
  ) {
    super();
    this.jid = jidOf(product);
    const { source, sources } = options;
    this.offered = sources;
    this.sources = sources ? entriesOf(sources) : source ? [entryOf({ id: 'music', name: source, kind: 'music' })] : [];
  }

  /** Offers other sources from now on. Call `register` for the products to know them; what plays goes on. */
  setSources(sources: Source[]): void {
    this.sources = entriesOf(sources);
    this.offered = sources;
  }

  get session(): Session | null {
    if (!this.current?.id) return null;
    const { leader, address, source } = this.current;
    return { leader, address, source };
  }

  /**
   * Adds this room to the configuration the products share. Without it every leader refuses us.
   * Writes only when the entry is not there yet or no longer right, and tells whether it did. The products can lose
   * an entry, so call it again now and then.
   */
  async register(): Promise<boolean> {
    await this.settle();
    return this.withKeeper(async (connection) => {
      const { revision, products } = parseConfiguration(await connection.request('set', CONFIGURATION_REQUEST));
      const entry = products.get(this.jid);
      if (entry?.name === this.product.name && entry.renderDelayMs === this.renderDelayMs && isDeepStrictEqual([entry.schemes, entry.sources], [SCHEMES, this.sources])) return false;
      // Without a single revision this was not the configuration, and writing would be a guess.
      if (!revision) throw new Error('the shared configuration could not be read');
      if (entry) await this.configure(connection, 'Erase', entry.revision, entry);
      await this.configure(connection, 'Insert', revision + 1, { schemes: SCHEMES, sources: this.sources });
      return true;
    });
  }

  /** Takes this room out of the shared configuration. */
  async unregister(): Promise<void> {
    await this.withKeeper(async (connection) => {
      const entry = parseConfiguration(await connection.request('set', CONFIGURATION_REQUEST)).products.get(this.jid);
      if (entry) await this.configure(connection, 'Erase', entry.revision, entry);
    });
  }

  /** Starts playing from this room to other products. Steps out of the session the room listens to, and ends what it played before. */
  async play(options: PlaybackOptions = {}): Promise<Playback> {
    await this.leave();
    await this.stopPlaying();
    return this.begin(entryOf({ id: 'music', name: options.source ?? this.product.name, kind: 'music' }));
  }

  private begin(source: SourceEntry): Playback {
    const { link } = this;
    const playback = new Playback(
      { jid: this.jid, name: this.product.name, clock: link.clock, audioPort: link.audioPort, webPort: link.webPort, connect: (jid) => link.connect(jid, this.jid) },
      source,
    );
    this.playbacks.add(playback);
    playback.once('end', () => this.playbacks.delete(playback));
    return playback;
  }

  private async stopPlaying(): Promise<void> {
    await Promise.all([...this.playbacks].map((playback) => playback.stop()));
  }

  /** Hands a Connect for one of our sources to whoever decides what plays. False when it is not one. */
  private choose(connection: Connection, { id, body }: IncomingRequest): boolean {
    const jid = connection.remote;
    const key = textOf(body, 'source') ?? textOf(body, 'sourceId');
    const at = this.sources.findIndex((one) => one.key === key || one.slot === key);
    const source = this.offered?.[at];
    if (!jid || !source) return false;
    const entry = this.sources[at]!;
    if ([...this.playbacks].some((playback) => playback.expects(jid, entry.key))) return false;
    // Only the last one counts.
    this.choices.get(jid)?.();
    let open = true;
    const close = () => {
      open = false;
      clearTimeout(timer);
      connection.off('close', close);
      if (this.choices.get(jid) === refuse) this.choices.delete(jid);
    };
    const refuse = () => {
      if (!open) return;
      close();
      connection.refuse(id);
    };
    const timer = setTimeout(refuse, CHOICE_TIMEOUT);
    connection.on('close', close);
    this.choices.set(jid, refuse);
    const playing = [...this.playbacks].filter((playback) => playback.plays(entry.key));
    const play = (along?: Playback): Playback => {
      if (!open) throw new Error(`${jid} no longer waits for ${source.name}`);
      if (along && !(this.playbacks.has(along) && along.plays(entry.key))) throw new Error(`that does not play ${source.name}`);
      close();
      let stream = null;
      for (const playback of this.playbacks) stream = playback.handOver(jid) ?? stream;
      const playback = along ?? this.begin(entry);
      playback.adopt(connection, id, stream);
      return playback;
    };
    if (!this.emit('choose', { jid, source, playing, play, refuse })) refuse();
    return true;
  }

  /** @internal Ends all this room does with other products. */
  async close(): Promise<void> {
    for (const refuse of [...this.choices.values()]) refuse();
    await Promise.all([this.leave(), this.stopPlaying()]);
    await this.settle();
  }

  /**
   * Listens along with what a product plays, without being invited. `leader` and `source` are those of its source:
   * a product that listens itself names the one it listens to. Ends what this room plays. The product plays on.
   */
  async listen(leader: string, source: string): Promise<Session> {
    await this.join(null, leader, source);
    if (!this.session) throw new Error('the session has ended');
    return this.session;
  }

  /** Steps out of the session. */
  leave(): Promise<void> {
    return this.stepOut(false);
  }

  private async stepOut(dismissed: boolean): Promise<void> {
    const { current } = this;
    if (!current) return;
    this.current = null;
    current.order.stop();
    if (!current.id) return;
    await this.signOff(current.connection, current.id).catch(() => undefined); // gone is gone
    this.emit('end', { dismissed });
  }

  /** @internal */
  attach(connection: Connection): void {
    connection.on('request', (request) => this.answer(connection, request));
    connection.on('notification', (body) => {
      if (this.current?.connection === connection) {
        this.emit('notification', body);
        this.readState(this.current, body);
        this.readListeners(this.current, body);
      }
      if (connection.remote) for (const playback of this.playbacks) playback.pressed(connection.remote, body);
    });
    connection.on('close', () => {
      for (const playback of this.playbacks) playback.closed(connection);
      if (this.current?.connection === connection) this.finish(this.current);
    });
  }

  private readState(current: Current, body: string): void {
    const state = /<type>PROGRESS_INFORMATION<\/type>.*?<state>(\w+)<\/state>/s.exec(body)?.[1];
    const { source } = current;
    // It went on to something else, which may have no progress to tell.
    const other = /<type>(SOURCE|NOW_PLAYING_ENDED)<\/type>/.test(body) || (body.includes('<type>SOURCE_EXPERIENCE_CHANGED</type>') && !body.includes(`<id>${escapeXml(source)}:`));
    if (state === undefined && !other) return;
    const paused = state === 'pause';
    if (paused === current.paused) return;
    current.paused = paused;
    if (current.id) this.emit('paused', paused);
  }

  /**
   * A leader does not say that it takes us out: it sends no more audio, and names the listeners without us. Of
   * several rooms on one address it names only one.
   */
  private readListeners(current: Current, body: string): void {
    const list = body.includes('<type>SOURCE_EXPERIENCE_CHANGED</type>') ? /<listener>(.*?)<\/listener>/s.exec(body)?.[1] : undefined;
    if (!current.id || list === undefined || !body.includes(`<jid>${escapeXml(current.leader)}</jid>`)) return;
    const named = [...list.matchAll(/<item>([^<]*)<\/item>/g)].map(([, jid]) => unescapeXml(jid!));
    if (named.includes(this.jid)) current.listed = true;
    else if (current.listed && !named.some((jid) => this.link.isOurs(jid))) void this.stepOut(true);
  }

  /** @internal Asks for the audio again, within the same session. */
  async renew(): Promise<void> {
    const { current } = this;
    if (!current?.id) return;
    try {
      // The leader counts every Connect. One left open keeps it looking for us long after we are gone, which
      // blocks its web interface, so the old one is closed first.
      await this.release(current);
      current.id = await this.ask(current);
    } catch {
      this.finish(current);
    }
  }

  /** @internal The address this room expects audio from. */
  get audioFrom(): string | null {
    return this.current?.address ?? null;
  }

  /** @internal A packet of the leader, or null for one without audio. */
  receive(sequence: number, packet: FpsPacket | null): void {
    const { current } = this;
    if (!current) return;
    if (!current.order.started) {
      if (!packet) return;
      // A leader can begin with a packet left over from what it played before, with a moment long gone.
      const playAt = this.link.clock.toLocal(packet.presentationTime);
      if (playAt !== null && playAt < process.hrtime.bigint()) return;
    }
    current.order.push(sequence, packet);
  }

  /** @internal A listener at this address asks for packets again. */
  again(address: string, sequences: number[]): void {
    for (const playback of this.playbacks) playback.again(address, sequences);
  }

  private take(current: Current, packet: FpsPacket, missing: number): void {
    if (this.current !== current) return;
    const playAt = this.link.clock.toLocal(packet.presentationTime);
    const { last } = current;
    current.last = packet;
    if (last && !missing) current.sampleRate = rateOf(last, packet) ?? current.sampleRate;
    const sampleRate = current.sampleRate ?? FPS_FORMAT.sampleRate;
    current.first.push({ ...packet, missing, playAt, sampleRate });
    if (current.sampleRate === null && current.first.length < MOST_WAITING) return;
    for (const chunk of current.first.splice(0)) this.hand(current, { ...chunk, sampleRate });
  }

  private hand(current: Current, chunk: AudioChunk): void {
    if (current.paused) return;
    if (!current.id) {
      if (current.early.length < 200) current.early.push(chunk);
      return;
    }
    current.meter?.hear(chunk.pcm, chunk.playAt);
    if (current.meter?.present !== false) this.emit('audio', chunk);
  }

  /**
   * Closes what we may have left open when we were cut off before. To a leader with nothing open it means nothing.
   */
  private async settle(): Promise<void> {
    const products = this.link.products().filter((jid) => !this.settled.has(jid) && jid !== this.current?.leader && ![...this.playbacks].some((playback) => playback.has(jid)));
    await Promise.all(
      products.map(async (jid) => {
        try {
          const connection = await this.link.connect(jid, this.jid);
          try {
            await this.signOff(connection, this.jid);
            this.settled.add(jid);
          } finally {
            connection.done();
          }
        } catch {
          // Not there, or not one that plays to others. It gets another chance when we close.
        }
      }),
    );
  }

  private async withKeeper<T>(work: (connection: Connection) => Promise<T>): Promise<T> {
    const keeper = this.link.keeper();
    if (!keeper) throw new Error('no product on the network keeps the shared configuration');
    const connection = await this.link.connect(keeper, this.jid);
    try {
      return await work(connection);
    } finally {
      connection.done();
    }
  }

  private async configure(connection: Connection, action: 'Insert' | 'Erase', revision: number, { schemes, sources }: { schemes: string[]; sources: SourceEntry[] }): Promise<void> {
    const request = registrationRequest(action, { product: this.product, revision, renderDelayMs: this.renderDelayMs, schemes, sources });
    const answer = await connection.request('set', request);
    if (textOf(answer, 'accepted') !== '1') throw new Error(`${connection.remote} did not accept our entry`);
  }

  private answer(connection: Connection, request: IncomingRequest): void {
    const { id, element, body } = request;
    if (element === 'Connect' && this.choose(connection, request)) return;
    if (this.playbackFor(connection, request)?.answer(connection, request)) return;
    switch (element) {
      case 'query':
        connection.reply(
          id,
          `<query xmlns="http://jabber.org/protocol/disco#info"><identity category="client" name="${escapeXml(this.product.name)}" type="product"></identity>${FEATURES.map((f) => `<feature var="${f}"></feature>`).join('')}</query>`,
        );
        return;
      case '_notification-subscribe':
        connection.reply(id, '<_notification-subscribe xmlns="beocore.notifications.1"><FullStatus><status></status></FullStatus></_notification-subscribe>');
        return;
      case '_notification-unsubscribe':
        connection.reply(id, '<_notification-unsubscribe xmlns="beocore.notifications.1"></_notification-unsubscribe>');
        return;
      case 'GetVolume':
        connection.reply(id, `<GetVolume xmlns="beocore.product.1"><volume>${Math.round(this.volume.level)}</volume></GetVolume>`);
        return;
      case 'GetVolumeMuted':
        connection.reply(id, `<GetVolumeMuted xmlns="beocore.product.1"><muted>${this.volume.muted ? 1 : 0}</muted></GetVolumeMuted>`);
        return;
      case 'GetVolumeRange':
        connection.reply(id, '<GetVolumeRange xmlns="beocore.product.1"><range><minimum>0</minimum><maximum>100</maximum></range></GetVolumeRange>');
        return;
      case 'Experiences':
        // What we play ourselves: a product that joins by itself chooses from these. Without an answer it waits, and so does the app.
        connection.reply(id, `<Experiences xmlns="beocore.player.1"><experienceInfo><list>${[...this.playbacks].map((playback) => playback.offer()).join('')}</list></experienceInfo></Experiences>`);
        return;
      case 'ConnectRequest':
        if (this.options.listens === false) {
          connection.refuse(id);
          return;
        }
        connection.reply(id, '<ConnectRequest xmlns="beocore.player.1"><connected>1</connected></ConnectRequest>');
        this.join(connection, textOf(body, 'jid') ?? connection.remote ?? '', textOf(body, 'source') ?? '').catch((error: Error) => this.emit('refused', error));
        return;
      case 'Disconnect':
        connection.reply(id, '<Disconnect xmlns="beocore.player.1"></Disconnect>');
        if (this.current?.connection === connection) this.finish(this.current);
        return;
      default:
        connection.refuse(id);
        this.emit('unhandled', request);
    }
  }

  /** The one the product listens to or was invited by; without sources a room plays one thing, and anyone can join that. */
  private playbackFor({ remote }: Connection, { element, body }: IncomingRequest): Playback | undefined {
    const all = [...this.playbacks];
    const key = textOf(body, 'source') ?? textOf(body, 'sourceId') ?? '';
    const own = element === 'Connect' ? all.find((one) => one.expects(remote ?? '', key)) : all.find((one) => one.has(remote ?? ''));
    return own ?? (this.offered ? undefined : all.at(-1));
  }

  // The invitation can come from any product in the session; the audio is always asked from the leader.
  private async join(invited: Connection | null, leader: string, source: string): Promise<void> {
    let mine: Current | null = null;
    try {
      await Promise.all([this.leave(), this.stopPlaying()]);
      const connection = invited && leader === invited.remote ? invited : await this.link.connect(leader, this.jid);
      const { address } = connection;
      const order = new FpsOrder((packet, missing) => mine && this.take(mine, packet, missing), (sequences) => this.link.again(address, sequences));
      mine = { leader, source, connection, address, id: null, order, sampleRate: null, first: [], last: null, listed: false, paused: false, early: [], meter: null };
      if (this.signal) mine.meter = new SignalMeter(this.signal, (present) => this.current === mine && this.emit('signal', present));
      this.current = mine;
      const status = await connection.request(
        'set',
        '<_notification-subscribe xmlns="beocore.notifications.1"><_notification-filter><Filter><Filter><includeKindFilter><item>playing</item><item>source</item></includeKindFilter><excludeTypeFilter></excludeTypeFilter></Filter></Filter></_notification-filter></_notification-subscribe>',
      );
      this.readState(mine, status);
      const id = await this.ask(mine);
      if (this.current !== mine) return;
      mine.id = id;
      this.emit('session', { leader, address: mine.address, source });
      for (const chunk of mine.early.splice(0)) this.hand(mine, chunk);
    } catch (error) {
      mine?.order.stop();
      if (mine && this.current !== mine) return;
      this.current = null;
      throw error;
    }
  }

  private async release({ connection, id }: Current): Promise<void> {
    await this.disconnect(connection, id ?? this.jid);
  }

  /**
   * Ends the audio and the notifications we asked for. A leader keeps on telling who subscribed, also when that
   * one crashed. Once our name is gone it looks for us without end, and its web interface, and with that the
   * B&O app, hangs.
   */
  private async signOff(connection: Connection, id: string): Promise<void> {
    await this.disconnect(connection, id);
    await connection.request('set', '<_notification-unsubscribe xmlns="beocore.notifications.1"></_notification-unsubscribe>');
  }

  private async disconnect(connection: Connection, id: string): Promise<void> {
    await connection.request('set', `<Disconnect xmlns="beocore.player.1"><connectionId>${escapeXml(id)}</connectionId></Disconnect>`);
  }

  /** Asks the leader for its audio. Resolves with the id of the connection. */
  private async ask({ connection, leader, source }: Current): Promise<string> {
    const known = source === LINE_IN ? SCHEMES : LABELS;
    const schemes = `<?xml version="1.0" encoding="utf-8"?>\n<CpCapabilities><ProtectionSchemes>${known.map((scheme) => `<Scheme>${scheme}</Scheme>`).join('')}</ProtectionSchemes></CpCapabilities>`;
    const answer = await connection.request(
      'set',
      `<Connect xmlns="beocore.player.1"><sourceId>${escapeXml(source)}</sourceId><connectionInfo>FPS://${hostOf(this.product)}</connectionInfo><contentProtectionInfo>${escapeXml(schemes)}</contentProtectionInfo><uniqueSourceId><source>${escapeXml(source)}</source><jid>${escapeXml(leader)}</jid></uniqueSourceId></Connect>`,
    );
    return textOf(answer, 'connectionId') ?? this.jid;
  }

  private finish(session: Current): void {
    if (this.current !== session) return;
    this.current = null;
    session.order.stop();
    if (session.id) this.emit('end', { dismissed: false });
  }
}
