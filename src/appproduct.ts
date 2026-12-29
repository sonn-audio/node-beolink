import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { createHash } from 'node:crypto';
import type { Publisher, Service } from './discovery.js';
import { jidOf, macOf } from './product.js';

/** A BeoSound Core. */
const TYPE = '3051';
const ITEM = '1293042';
const MODEL = 'EZ3';
const SOFTWARE = '6.5.58120.11794462';
/** The top of the scale of a product. */
const MAXIMUM = 90;
const BEAT = 5000;
const UPDATE_CHECK = 1500;
const BODY_MOST = 64 * 1024;
/** The app shows a source by its id: one that begins like this is there, whatever comes after it. */
const SOCKET = 'linein-';

export interface AppProductOptions {
  /** The name in the app. */
  name: string;
  /** Eight digits, made up and stable. Never the serial number of a real product, nor one another product here has. */
  serial: string;
  /** Our IPv4 address on the network of the app. */
  address: string;
  /** TCP. Every product on an address needs its own, and keeps it: the app does not add one that took over the port of another. */
  port: number;
  publisher: Publisher;
  sources?: AppSource[];
  /** How long nothing plays before the app is told that the room is off. */
  standbyMs?: number;
}

/** Something to choose in the app. */
export interface AppSource {
  /** Letters, digits, - and _. */
  id: string;
  name: string;
}

export interface AppTrack {
  title: string;
  artist?: string;
  album?: string;
  /** The URL of a picture. */
  image?: string;
  /** In seconds. */
  duration?: number;
  /** The name of the station, for radio that also tells what is on. */
  station?: string;
}

/** What another product plays, when the room plays along with it. */
export interface AppLeader {
  jid: string;
  name?: string;
  source: { id: string; name?: string; type?: string; category?: string };
}

/** What sort of thing plays. The app has a pause button for radio and music, and mutes a line-in instead. */
export type AppKind = 'linein' | 'radio' | 'music';
export type AppState = 'play' | 'pause' | 'stop';
export type AppCommand = 'play' | 'pause' | 'stop' | 'next' | 'previous';

interface AppProductEvents {
  /** A source was chosen in the app. */
  source: [string];
  command: [AppCommand];
  /** A source of another product was chosen in the app, from those given to `setBorrowed`. */
  borrow: [AppLeader];
  /** Turned off in the app. */
  off: [];
  /** 0 to 100. */
  level: [number];
  muted: [boolean];
  /** The app asked for something there is no answer to. */
  /** Has the product with this jid play along. */
  join: [jid: string];
  /** Takes the product with this jid out. */
  leave: [jid: string];
  unhandled: [{ method: string; path: string }];
}

const COMMANDS: Record<string, AppCommand> = { Play: 'play', Pause: 'pause', Stop: 'stop', Forward: 'next', Backward: 'previous' };

const TYPES: Record<AppKind, { type: string; category: string }> = {
  linein: { type: 'A.AUX', category: 'MUSIC' },
  radio: { type: 'BEO RADIO', category: 'RADIO' },
  music: { type: 'MUSIC', category: 'MUSIC' },
};
/** The app drops a track that has no length. */
const UNKNOWN_DURATION = 1;
/** A room can stop for a moment between two things, and the app empties its player at standby. */
const STANDBY_MS = 5000;

const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/**
 * A room of ours as a product in the B&O app: found there, added there, and controlled from there. It stands on
 * its own and needs no `Beolink`.
 */
export class AppProduct extends EventEmitter<AppProductEvents> {
  readonly jid: string;
  private readonly host: string;
  private readonly mac: string;
  private readonly services: Service[];
  private readonly ears = new Set<ServerResponse>();
  private server: Server | null = null;
  private sources: AppSource[];
  private source: AppSource | null = null;
  private leader: AppLeader | null = null;
  private borrowed: AppLeader[] = [];
  private others: { available: string[]; playing: string[] } = { available: [], playing: [] };
  private track: AppTrack | null = null;
  private state: AppState = 'stop';
  private kind: AppKind = 'music';
  private standby: NodeJS.Timeout | null = null;
  private position = 0;
  /** When what plays began, as the products write it. */
  private since = '';
  private level = 0;
  private muted = false;
  private checking = false;
  private check: NodeJS.Timeout | null = null;
  private count = 0;

  constructor(private readonly options: AppProductOptions) {
    super();
    const { name, serial, port } = options;
    this.jid = jidOf({ name, serial, type: TYPE, item: ITEM });
    this.host = `BeoSound-Core-${serial}.local`;
    this.mac = macOf({ name, serial });
    this.sources = options.sources ?? [];
    const services = 'BeoInput,BeoNotify,BeoZone,BeoDevice,BeoContent,BeoHome,BeoSecurity';
    this.services = [
      { name, type: '_beoremote._tcp', host: this.host, port, text: { assoc: '', item: ITEM, jid: this.jid, mac: this.mac, name, productType: MODEL, services, type: TYPE } },
      { name, type: '_beo_settings._tcp', host: this.host, port },
    ];
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((request, response) => void this.answer(request, response));
    server.on('clientError', (error: Error & { rawPacket?: Buffer }, socket) => this.answerPing(error.rawPacket, socket));
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.options.port, this.options.address, () => {
          server.off('error', reject);
          resolve();
        });
      });
      await this.options.publisher.start();
    } catch (error) {
      await this.stop();
      throw error;
    }
    for (const service of this.services) this.options.publisher.publish(service);
  }

  async stop(): Promise<void> {
    const { server } = this;
    if (!server) return;
    this.server = null;
    this.stayOn();
    for (const service of this.services) this.options.publisher.unpublish(service);
    if (this.check) clearTimeout(this.check);
    this.check = null;
    this.checking = false;
    if (!server.listening) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  setSources(sources: AppSource[]): void {
    const before = this.sources;
    this.sources = sources;
    if (this.source && !sources.some(({ id }) => id === this.source!.id)) this.source = null;
    if (JSON.stringify(before) !== JSON.stringify(sources)) this.tell(LIST_NEWS);
  }

  /** The sources of other products that can be chosen in the room, below its own, as a product shows those it is linked to. */
  setBorrowed(borrowed: AppLeader[]): void {
    const before = this.borrowed;
    this.borrowed = borrowed;
    if (JSON.stringify(before) !== JSON.stringify(borrowed)) this.tell(LIST_NEWS);
  }

  /**
   * What plays now. `source` is the id of a source given before, or null for something else. `leader` is the product
   * the room plays along with.
   */
  setPlaying({ source, state, kind = 'music', track, position, leader }: { source: string | null; state: AppState; kind?: AppKind; track?: AppTrack | null; position?: number; leader?: AppLeader | null }): void {
    const chosen = this.sources.find(({ id }) => id === source) ?? null;
    const started = this.state === 'stop' && state !== 'stop';
    const stopped = this.state !== 'stop' && state === 'stop';
    const changed = chosen?.id !== this.source?.id || kind !== this.kind || started || stopped || JSON.stringify(leader ?? null) !== JSON.stringify(this.leader);
    const sameTrack = JSON.stringify(track ?? null) === JSON.stringify(this.track);
    if (!this.since || state === 'stop' || this.state === 'stop') this.since = new Date().toISOString().replace('Z', '000');
    this.source = chosen;
    this.leader = leader ?? null;
    this.state = state;
    this.kind = kind;
    this.track = track ?? null;
    this.position = position ?? 0;
    if (changed) this.tell(this.sourceNews());
    if (changed || !sameTrack) this.tell(this.trackNews());
    this.tell(this.progressNews());
    if (state !== 'stop') this.stayOn();
    else if (stopped) this.standby = setTimeout(() => this.tell(['SHUTDOWN', 'device', { reason: 'standby' }]), this.options.standbyMs ?? STANDBY_MS).unref();
  }

  private stayOn(): void {
    if (this.standby) clearTimeout(this.standby);
    this.standby = null;
  }

  /** 0 to 100. */
  setVolume(level: number, muted = false): void {
    if (level === this.level && muted === this.muted) return;
    this.level = level;
    this.muted = muted;
    this.tell(this.volumeNews());
  }

  /** Before it adds a product, the app sees whether it is there, in lines that end in a bare LF. Node refuses those. */
  private answerPing(packet: Buffer | undefined, socket: Duplex): void {
    if (!socket.writable) {
      socket.destroy();
      return;
    }
    const ping = /^GET \/Ping[ ?]/.test(packet?.toString('latin1', 0, 32) ?? '');
    socket.end(`HTTP/1.1 ${ping ? '200 OK' : '400 Bad Request'}\r\nConnection: close\r\nDevice-Jid: ${this.jid}\r\nContent-Length: 0\r\n\r\n`);
  }

  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.on('error', () => undefined);
    response.setHeader('Device-Jid', this.jid);
    const method = request.method ?? 'GET';
    const [page, query = ''] = (request.url ?? '/').split('?', 2);
    const path = page!.replace(/\/+$/, '');
    let body: string | null;
    try {
      body = await read(request);
    } catch {
      return; // the app went away
    }
    if (body === null) {
      response.writeHead(413, { Connection: 'close' }).end();
      return;
    }
    if (method === 'GET' && path === '/BeoNotify/Notifications') {
      this.follow(response);
      return;
    }
    const answer = method === 'GET' ? this.page(path) : this.change(method, path, body, new URLSearchParams(query).get('jid'));
    if (answer === undefined) this.emit('unhandled', { method, path });
    const text = answer === null ? '' : JSON.stringify(answer ?? {});
    response.writeHead(answer === undefined ? 404 : 200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }).end(text);
  }

  /**
   * The products that can play along with the room, which is what the app offers under multiroom, and those that do.
   * The app shows of them what was added to it. The answer to a `join` or a `leave`.
   */
  setListeners({ available, playing }: { available: string[]; playing: string[] }): void {
    if (JSON.stringify(this.others) === JSON.stringify({ available, playing })) return;
    this.others = { available, playing };
    if (this.primary()) this.tell(['SOURCE_EXPERIENCE_CHANGED', 'source', { primaryExperience: this.heard() }]);
  }

  private follow(response: ServerResponse): void {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    this.ears.add(response);
    const beat = setInterval(() => response.write('\r\n'), BEAT);
    response.on('close', () => {
      clearInterval(beat);
      this.ears.delete(response);
    });
    for (const news of [this.sourceNews(), this.trackNews(), this.progressNews(), this.volumeNews(), this.updateNews()]) response.write(this.line(news));
  }

  private tell(news: News): void {
    if (!this.ears.size) return;
    const line = this.line(news);
    for (const response of this.ears) response.write(line);
  }

  private line([type, kind, data]: News): string {
    const timestamp = new Date().toISOString().replace('Z', '000');
    return `${JSON.stringify({ notification: { id: ++this.count, timestamp, type, kind, data } })}\r\n\r\n`;
  }

  /** Undefined when there is no such page, null for one without content. */
  private page(path: string): object | null | undefined {
    switch (path) {
      case '/Ping':
        return null;
      case '/BeoDevice':
        return this.device();
      case '/BeoDevice/productFriendlyName':
        return this.friendlyName();
      case '/BeoDevice/softwareUpdate':
        return this.softwareUpdate();
      case '/BeoDevice/credentials':
      case '/BeoDevice/credentials/credential':
        return CREDENTIALS;
      case '/BeoZone/Zone/Sources':
        return { sources: [...this.sources.map((source) => [this.sourceId(source), this.describe(source)]), ...this.borrowed.map((one) => [borrowedId(one), this.describeLeader(one)])] };
      case '/BeoZone/Zone/ActiveSources':
        return this.activeSources();
      case '/BeoZone/Zone/Sound/Volume':
        return { volume: this.volume() };
      case '/BeoZone/Zone/Sound/Volume/Speaker':
        return this.volume();
      default:
        return undefined;
    }
  }

  private change(method: string, path: string, body: string, jid: string | null): object | null | undefined {
    const sent = asRecord(parse(body));
    if (path === '/BeoZone/Zone/ActiveSources/primaryExperience') {
      if (method === 'DELETE') {
        if (jid && jid !== this.jid) this.emit('leave', jid);
        else this.emit('off');
        return null;
      }
      const listener = asRecord(sent['listener'] ?? sent['Listener'])['jid'];
      if (typeof listener !== 'string') return undefined;
      if (listener !== this.jid) this.emit('join', listener);
      return sent;
    }
    if (path === '/BeoZone/Zone/ActiveSources') {
      const id = asRecord(asRecord(sent['primaryExperience'])['source'])['id'];
      const borrowed = this.borrowed.find((one) => borrowedId(one) === id);
      if (borrowed) {
        this.emit('borrow', borrowed);
        return { ...this.activeSources(), activeSources: { primary: id, primaryJid: borrowed.jid } };
      }
      const source = this.sources.find((one) => this.sourceId(one) === id);
      // One that has just gone can still be on the screen. The app hears what plays, not that there is an error.
      if (!source) return this.activeSources();
      this.emit('source', source.id);
      return { ...this.activeSources(), activeSources: { primary: id, primaryJid: this.jid } };
    }
    const [, stream, phase] = /^\/BeoZone\/Zone\/Stream\/(\w+)(?:\/(\w+))?$/.exec(path) ?? [];
    const command = stream && COMMANDS[stream];
    if (command) {
      // A button is pressed, and then let go.
      if (phase !== 'Release') this.emit('command', command);
      return null;
    }
    const [, part] = /^\/BeoZone\/Zone\/Sound\/Volume\/Speaker\/(Level|Muted)$/i.exec(path) ?? [];
    if (part) {
      if (part.toLowerCase() === 'level' && typeof sent['level'] === 'number') this.emit('level', Math.round((Math.min(MAXIMUM, Math.max(0, sent['level'])) / MAXIMUM) * 100));
      else if (part.toLowerCase() === 'muted' && typeof sent['muted'] === 'boolean') this.emit('muted', sent['muted']);
      else return undefined;
      return sent;
    }
    // The name of a room is not the app's to change, but refusing it ends the adding.
    if (path === '/BeoDevice/productFriendlyName') return this.friendlyName();
    if (path === '/BeoDevice/softwareUpdate/state') {
      this.checkForUpdates();
      return this.softwareUpdate();
    }
    // An account the app hands over is let go of here: it is not read, and not kept.
    if (path.startsWith('/BeoDevice/credentials')) return CREDENTIALS;
    return undefined;
  }

  /** There is never one. But the app waits for a check that ends. */
  private checkForUpdates(): void {
    this.checking = true;
    this.tell(this.updateNews());
    if (this.check) clearTimeout(this.check);
    this.check = setTimeout(() => {
      this.checking = false;
      this.tell(this.updateNews());
    }, UPDATE_CHECK);
  }

  private sourceId({ id }: AppSource): string {
    return `${SOCKET}${id}:${this.jid}`;
  }

  private describe(source: AppSource): object {
    const id = this.sourceId(source);
    const href = `./${encodeURIComponent(id)}`;
    return {
      id,
      friendlyName: source.name,
      sourceType: { type: 'LINE IN' },
      category: 'MUSIC',
      inUse: true,
      profile: '',
      borrowed: false,
      linkable: true,
      recommendedIrMapping: [],
      contentProtection: { schemeList: ['NONE'] },
      embeddedBinary: { schemeList: [] },
      product: { jid: this.jid, friendlyName: this.options.name },
      jid: this.jid,
      remoteLists: ['music'],
      _links: { self: { href } },
    };
  }

  /** What plays that was not chosen in the app still has to be something. */
  private playing(): AppSource | null {
    return this.state === 'stop' ? null : (this.source ?? { id: 'music', name: this.options.name });
  }

  /** The id of what plays and whose it is, or null. */
  private primary(): { id: string; jid: string } | null {
    if (this.leader && this.state !== 'stop') return { id: borrowedId(this.leader), jid: this.leader.jid };
    const source = this.playing();
    return source && { id: this.sourceId(source), jid: this.jid };
  }

  private describeLeader(leader: AppLeader): object {
    const { jid, name, source } = leader;
    const id = borrowedId(leader);
    return {
      ...this.describe({ id: source.id, name: source.name ?? source.id }),
      id,
      sourceType: { type: source.type ?? 'MUSIC' },
      category: source.category ?? 'MUSIC',
      borrowed: true,
      linkable: true,
      product: { jid, friendlyName: name ?? jid.split('@')[0]! },
      jid,
      _links: { self: { href: `./${encodeURIComponent(id)}` } },
    };
  }

  private describePlaying(source: AppSource): object {
    const { type, category } = TYPES[this.kind];
    return { ...this.describe(source), sourceType: { type }, category };
  }

  /** What plays, as the news has it: with those that hear it as a plain list, the room itself last. */
  private heard(): object {
    const source = this.playing();
    if (!source) return {};
    return {
      source: this.leader ? this.describeLeader(this.leader) : this.describePlaying(source),
      listener: this.leader ? [this.jid, this.leader.jid] : [...this.others.playing, this.jid],
      lastUsed: this.since,
      state: this.state,
    };
  }

  private experience(): Record<string, unknown> {
    const source = this.playing();
    if (!source) return { source: {} };
    const listeners = this.leader ? [this.leader.jid, this.jid] : [this.jid, ...this.others.playing];
    const jids = this.leader ? listeners : [...new Set([this.jid, ...this.others.playing, ...this.others.available])];
    return {
      source: this.leader ? this.describeLeader(this.leader) : this.describePlaying(source),
      listenerList: {
        listener: listeners.map((jid) => ({ jid, _links: { '/relation/delete': { href: `./primaryExperience/?jid=${encodeURIComponent(jid)}` } } })),
        _capabilities: { editable: ['listener.jid'], value: { 'listener.jid': jids } },
        _links: { '/relation/create': { href: './primaryExperience' } },
      },
      state: this.state,
      _links: { '/relation/delete': { href: './primaryExperience' } },
    };
  }

  private activeSources(): object {
    const primary = this.primary();
    const experience = this.experience();
    const _capabilities = { editable: ['id'], value: { id: [...this.sources.map((one) => this.sourceId(one)), ...this.borrowed.map(borrowedId)] } };
    return {
      primaryExperience: { ...experience, source: { ...asRecord(experience['source']), _capabilities } },
      activeSources: { primary: primary?.id ?? '', primaryJid: primary?.jid ?? '' },
    };
  }

  private volume(): object {
    return { speaker: { level: Math.round((this.level / 100) * MAXIMUM), muted: this.muted, range: { minimum: 0, maximum: MAXIMUM } } };
  }

  private sourceNews(): News {
    const primary = this.primary();
    return ['SOURCE', 'source', primary ? { primary: primary.id, primaryJid: primary.jid, primaryExperience: this.heard() } : {}];
  }

  private trackNews(): News {
    const { track } = this;
    if (!track || this.state === 'stop') return ['NOW_PLAYING_ENDED', 'playing', {}];
    const image = track.image ? [{ url: track.image, size: 'large', mediatype: '' }] : [];
    if (this.leader ? !track.duration : this.kind === 'radio') {
      const { title, artist, station = title } = track;
      // The app leaves out a station that has nothing on.
      const live = station === title ? artist || title : [artist, title].filter(Boolean).join(' - ');
      return ['NOW_PLAYING_NET_RADIO', 'playing', { name: station, liveDescription: live, image, stationId: this.trackId(), playQueueItemId: this.trackId() }];
    }
    return [
      'NOW_PLAYING_STORED_MUSIC',
      'playing',
      { name: track.title, artist: track.artist ?? '', album: track.album ?? '', duration: Math.round(track.duration || UNKNOWN_DURATION), trackImage: image, albumImage: image, playQueueItemId: this.trackId() },
    ];
  }

  private progressNews(): News {
    const data = this.track?.duration && this.state !== 'stop' ? { position: Math.round(this.position), totalDuration: Math.round(this.track.duration), playQueueItemId: this.trackId() } : {};
    return ['PROGRESS_INFORMATION', 'playing', { state: this.state, ...data }];
  }

  private trackId(): string {
    return createHash('sha1').update(JSON.stringify(this.track)).digest('hex').slice(0, 16);
  }

  private volumeNews(): News {
    return ['VOLUME', 'renderer', this.volume()];
  }

  private updateNews(): News {
    return ['SOFTWARE_UPDATE_STATE', 'device', { state: this.checking ? 'checkingForUpdates' : 'idle' }];
  }

  private friendlyName(): object {
    return { productFriendlyName: this.options.name, _capabilities: { editable: ['productFriendlyName'] }, _links: { '/relation/modify': { href: './productFriendlyName' } } };
  }

  private device(): object {
    const { serial } = this.options;
    const profile = (name: string, path = name) => ({ name: `${name}Profile`, version: 1, _links: { self: { href: `./${path}/` } } });
    return {
      beoDevice: {
        productId: { productType: MODEL, typeNumber: TYPE, serialNumber: serial, itemNumber: ITEM },
        productFamily: 'core',
        productFriendlyName: this.friendlyName(),
        productImage: [],
        software: { version: SOFTWARE, softwareUpdateProductTypeId: 69 },
        hardware: { version: MODEL, type: TYPE, item: ITEM, serial, bom: '', pcb: 'unknown', variant: 'unknown', mac: this.mac.toUpperCase() },
        profiles: [profile('credential', 'credentials'), profile('softwareUpdate')],
        anonymousProductId: createHash('sha256').update(this.jid).digest('base64'),
      },
    };
  }

  private softwareUpdate(): object {
    const links = (href: string) => ({ '/relation/modify': { href } });
    return {
      profile: {
        name: 'softwareUpdateProfile',
        version: 1,
        _links: { self: { href: './' } },
        softwareUpdate: {
          mode: { mode: 'automatic', _capabilities: { editable: ['mode'], value: { mode: ['manual', 'automatic'] } }, _links: links('./mode') },
          state: { state: this.checking ? 'checkingForUpdates' : 'idle', _capabilities: { editable: ['state'], value: { state: ['checkingForUpdates'] } }, _links: links('./state') },
          latestCheck: new Date().toISOString().slice(0, 19),
          version: SOFTWARE,
          releaseDescription: { short: '', long: '' },
        },
      },
    };
  }
}

const borrowedId = ({ jid, source }: AppLeader): string => `${source.id}:${jid}`;

type News = [type: string, kind: string, data: object];

/** The app then reads the list again. */
const LIST_NEWS: News = ['SOURCE_LIST_CHANGED', 'content', {}];

const CREDENTIALS = {
  credential: {
    beoCloud: { account: [], _links: { '/relation/create': { href: '.' }, self: { href: '.?search=service=%22beoCloud%22' } } },
    _links: { self: { href: '.' } },
  },
};

/** Null when it is more than anything the app has to say. */
async function read(request: IncomingMessage): Promise<string | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    size += (part as Buffer).length;
    if (size > BODY_MOST) return null;
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts).toString('utf8');
}

function parse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}
