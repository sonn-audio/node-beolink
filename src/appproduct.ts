import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { createHash } from 'node:crypto';
import type { Publisher, Service } from './discovery.js';
import { jidOf, macOf } from './product.js';

/** Which product a room is to the app. */
export interface AppModel {
  type: string;
  item: string;
  /** The code the products know it by. */
  code: string;
  host: string;
  family: string;
  software: string;
}

const BEOSOUND_CORE: AppModel = { type: '3051', item: '1293042', code: 'EZ3', host: 'BeoSound-Core', family: 'core', software: '6.5.58120.11794462' };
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
  /** A part of the queue behind what plays, or null when it does not come from one. Asked for no more than it is shown. */
  queue?: (start: number, count: number) => AppQueue | null;
  /** How long nothing plays before the app is told that the room is off. */
  standbyMs?: number;
}

/** Something to choose in the app. */
export interface AppSource {
  /** Letters, digits, - and _. */
  id: string;
  name: string;
  /** A CD changer: the app shows its six discs. Only on a `ConnectCore`, and for one source of it. */
  discs?: boolean;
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
  /** Of a CD changer: the disc, and the track on it. */
  disc?: number;
  number?: number;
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
export type AppCommand = 'play' | 'pause' | 'stop' | 'next' | 'previous' | 'shuffle' | 'repeat';

export interface AppQueueItem extends Omit<AppTrack, 'station'> {
  /** Of this place in the queue: the same track twice has two. */
  id: string;
}

export interface AppQueue {
  /** The part that was asked for. */
  items: AppQueueItem[];
  total: number;
  /** Which one plays, counted from the start of the queue. */
  current: number;
  shuffle?: boolean;
  repeat?: 'off' | 'all' | 'one';
}

/** What the app wants done to the queue. `before` is null for the end. */
export type AppQueueChange = { action: 'play' | 'remove'; id: string } | { action: 'move'; id: string; before: string | null } | { action: 'clear' } | AppQueueAdd;

/** A track of a media server on the network, chosen in the app. An album comes as one of these for each track, in order. */
export interface AppQueueAdd {
  action: 'add';
  /** Where the media server has it. */
  url: string;
  title: string;
  artist: string;
  /** Its place, counted from the start of the queue. Can be past the end. */
  index: number;
  /** Whether it is to play now. */
  play: boolean;
}

/** A pair of speakers on the USB socket. The app knows `Beolab 50` and `Beolab 90`, written like that. */
export interface UsbSpeakers {
  type: string;
  /** Of the speaker itself: with it the app leads to the settings of the pair, when it knows it. */
  serial: string;
  /**
   * Whether they were set up in the app. Until then it offers to, which takes the pair out of the list of products and
   * puts it under this one. Told by `speakers`.
   */
  linked?: boolean;
}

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
  queue: [AppQueueChange];
  /** Another place in what plays, in seconds. Only of a `ConnectCore`. */
  seek: [number];
  /** Has the product with this jid play along. */
  join: [jid: string];
  /** Takes the product with this jid out. */
  leave: [jid: string];
  /** A disc was chosen in the app, of the source with this id. Only for a `ConnectCore`. */
  disc: [source: string, disc: number];
  /** The speakers on USB were set up in the app. Only of a `ConnectCore`. */
  speakers: [UsbSpeakers];
  /** The app asked for something there is no answer to. */
  unhandled: [{ method: string; path: string }];
}

const COMMANDS: Record<string, AppCommand> = { Play: 'play', Pause: 'pause', Stop: 'stop', Forward: 'next', Backward: 'previous', Shuffle: 'shuffle', Repeat: 'repeat' };

const TYPES: Record<AppKind, { type: string; category: string }> = {
  linein: { type: 'A.AUX', category: 'MUSIC' },
  radio: { type: 'BEO RADIO', category: 'RADIO' },
  music: { type: 'MUSIC', category: 'MUSIC' },
};
/** The app drops a track that has no length. */
const UNKNOWN_DURATION = 1;
/** A room can stop for a moment between two things, and the app empties its player at standby. */
const STANDBY_MS = 5000;
/** The name the app expects for the queue of what is called MUSIC. */
const QUEUE = 'music';
const QUEUE_PAGE = 200;
const QUEUE_PATH = '/BeoZone/Zone/PlayQueue';
const REPEAT = { off: 'off', all: 'repeatAll', one: 'repeatCurrentItem' };

export const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/**
 * A room of ours as a product in the B&O app: found there, added there, and controlled from there. It stands on
 * its own and needs no `Beolink`.
 */
export class AppProduct extends EventEmitter<AppProductEvents> {
  readonly jid: string;
  protected readonly host: string;
  protected readonly mac: string;
  protected readonly services: Service[];
  private readonly ears = new Set<ServerResponse>();
  private server: Server | null = null;
  protected sources: AppSource[];
  protected source: AppSource | null = null;
  protected leader: AppLeader | null = null;
  protected borrowed: AppLeader[] = [];
  protected others: { available: string[]; playing: string[] } = { available: [], playing: [] };
  protected track: AppTrack | null = null;
  protected state: AppState = 'stop';
  protected kind: AppKind = 'music';
  private standby: NodeJS.Timeout | null = null;
  /** The place in the queue of what plays, or null without a queue. */
  protected item: string | null = null;
  private revision = 1;
  protected position = 0;
  /** When what plays began, as the products write it. */
  private since = '';
  protected level = 0;
  protected muted = false;
  private checking = false;
  private check: NodeJS.Timeout | null = null;
  private count = 0;

  constructor(protected readonly options: AppProductOptions, protected readonly model: AppModel = BEOSOUND_CORE) {
    super();
    const { name, serial, port } = options;
    this.jid = jidOf({ name, serial, type: model.type, item: model.item });
    this.host = `${model.host}-${serial}.local`;
    this.mac = macOf({ name, serial });
    this.sources = options.sources ?? [];
    const services = 'BeoInput,BeoNotify,BeoZone,BeoDevice,BeoContent,BeoHome,BeoSecurity';
    this.services = [
      { name, type: '_beoremote._tcp', host: this.host, port, text: { assoc: '', item: model.item, jid: this.jid, mac: this.mac, name, productType: model.code, services, type: model.type } },
      { name, type: '_beo_settings._tcp', host: this.host, port },
    ];
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = this.webServer();
    this.server = server;
    try {
      await listen(server, this.options.port, this.options.address);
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
    await shut(server);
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
    const queued = this.item !== null;
    const item = this.currentItem();
    const sameItem = item === this.item;
    this.item = item;
    if (changed) this.tell(this.sourceNews());
    if (changed || !sameTrack || !sameItem) this.tell(this.trackNews());
    // Without a queue what plays is all there is in it.
    if (this.queued() && (changed || queued !== (item !== null) || (item === null && !sameTrack))) this.queueChanged();
    this.tell(this.progressNews());
    if (state !== 'stop') this.stayOn();
    else if (stopped) this.standby = setTimeout(() => this.wentOff(), this.options.standbyMs ?? STANDBY_MS).unref();
  }

  protected wentOff(): void {
    this.standby = null;
    this.tell(['SHUTDOWN', 'device', { reason: 'standby' }]);
  }

  /** To be called when something in the queue changed. The app then reads it again. */
  queueChanged(): void {
    this.revision += 1;
    if (this.queued()) this.tell(this.queueNews());
  }

  /** Whether the app shows a queue with what plays. */
  private queued(): boolean {
    return this.kind === 'music' && this.state !== 'stop' && !this.leader;
  }

  private currentItem(): string | null {
    const { queue } = this.options;
    if (!queue || !this.queued()) return null;
    const whole = queue(0, 0);
    return (whole && queue(whole.current, 1)?.items[0]?.id) ?? null;
  }

  protected stayOn(): void {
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

  protected webServer(): Server {
    const server = createServer((request, response) => void this.answer(request, response));
    return server.on('clientError', (error: Error & { rawPacket?: Buffer }, socket) => this.answerPing(error.rawPacket, socket));
  }

  /** Before it adds a product, the app sees whether it is there, in lines that end in a bare LF. Node refuses those. */
  private answerPing(packet: Buffer | undefined, socket: Duplex): void {
    if (!socket.writable) {
      socket.destroy();
      return;
    }
    const [, page] = /^GET (\/[^ ?\r\n]*)/.exec(packet?.toString('latin1', 0, 128) ?? '') ?? [];
    const answer = page === undefined ? undefined : this.ping(page);
    const text = answer ? JSON.stringify(answer) : '';
    const type = answer ? 'Content-Type: application/json\r\n' : '';
    socket.end(`HTTP/1.1 ${answer === undefined ? '400 Bad Request' : '200 OK'}\r\nConnection: close\r\n${type}Device-Jid: ${this.jid}\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
  }

  /** What is answered to a question with bare line ends: undefined to none, null without content. */
  protected ping(page: string): object | null | undefined {
    return page === '/Ping' ? null : undefined;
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
    const [status, answer] = this.reply(method, path, body, new URLSearchParams(query));
    if (status === 404) this.emit('unhandled', { method, path });
    if (status === 204) {
      response.writeHead(status).end();
      return;
    }
    const text = answer === null ? '' : JSON.stringify(answer);
    response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }).end(text);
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
    for (const news of [this.sourceNews(), this.trackNews(), this.progressNews(), this.volumeNews(), this.updateNews(), ...(this.queued() ? [this.queueNews()] : [])]) response.write(this.line(news));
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

  protected reply(method: string, path: string, body: string, query: URLSearchParams): Reply {
    const answer = method === 'GET' ? this.page(path, query) : this.change(method, path, body, query);
    return answer === undefined ? [404, {}] : [200, answer];
  }

  /** Undefined when there is no such page, null for one without content. */
  private page(path: string, query: URLSearchParams): object | null | undefined {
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
      case QUEUE_PATH:
        return this.playQueue(query);
      case '/BeoZone/Zone/Sound/Volume':
        return { volume: this.volume() };
      case '/BeoZone/Zone/Sound/Volume/Speaker':
        return this.volume();
      default:
        return undefined;
    }
  }

  private change(method: string, path: string, body: string, query: URLSearchParams): object | null | undefined {
    const sent = asRecord(parse(body));
    const jid = query.get('jid');
    if (path === QUEUE_PATH || path.startsWith(`${QUEUE_PATH}/`)) return this.changeQueue(method, path.slice(QUEUE_PATH.length + 1), sent, query.get('id'));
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
    const [, stream, phase] = /^\/BeoZone\/Zone\/(?:Stream|List)\/(\w+)(?:\/(\w+))?$/.exec(path) ?? [];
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

  private changeQueue(method: string, page: string, sent: Record<string, unknown>, before: string | null): object | null | undefined {
    if (page === 'PlayPointer' && method !== 'DELETE') {
      const { playQueueItemId: id, position } = asRecord(sent['playPointer']);
      // A tap on an item comes with position 0. Any other is a seek.
      if (typeof id !== 'string' || (typeof position === 'number' && position > 0)) return undefined;
      this.emit('queue', { action: 'play', id });
      return null;
    }
    const id = decoded(page);
    if (id === null) return undefined;
    if (method === 'DELETE') this.emit('queue', id ? { action: 'remove', id } : { action: 'clear' });
    else if (id && before !== null) this.emit('queue', { action: 'move', id, before: before || null });
    else return undefined;
    return null;
  }

  /** A part of the queue, counted from what plays: the app begins 100 before it, and then asks for what is next. */
  private playQueue(query: URLSearchParams): object {
    const number = (name: string, other: number) => (/^-?\d{1,9}$/.test(query.get(name) ?? '') ? Number(query.get(name)) : other);
    const count = Math.min(QUEUE_PAGE, Math.max(1, number('count', QUEUE_PAGE)));
    const { queue } = this.options;
    const whole = this.item === null ? null : (queue?.(0, 0) ?? null);
    const current = whole?.current ?? 0;
    const from = current + number('offset', 0);
    const start = Math.max(0, from);
    const end = Math.max(start, from + count);
    const items = whole ? (queue!(start, end - start)?.items ?? []) : this.queued() && this.track && start === 0 ? [{ ...this.track, id: this.itemId() }] : [];
    const total = whole?.total ?? items.length;
    const next = start + items.length;
    return {
      playQueue: {
        id: QUEUE,
        offset: start - current,
        count: items.length,
        startOffset: -current,
        total,
        playNowId: this.queued() && this.track ? this.itemId() : '',
        random: whole?.shuffle ? 'random' : 'off',
        repeat: REPEAT[whole?.repeat ?? 'off'],
        playQueueItem: items.map((item) => this.describeItem(item, whole !== null)),
        revision: this.revision,
        _links: {
          '/relation/modify': { href: '.' },
          '/relation/playpointer': { href: `${QUEUE_PATH}/PlayPointer` },
          ...(items.length && next < total ? { next: { href: `./?offset=${next - current}&count=${count}` } } : {}),
        },
      },
    };
  }

  private describeItem({ id, title, artist, image, duration }: AppQueueItem, editable: boolean): object {
    const href = `./${encodeURIComponent(id)}`;
    const track = {
      id,
      name: title,
      artistName: artist ?? '',
      artist: artist ? [{ id: artist, name: artist, image: [] }] : [],
      trackNumber: 0,
      genre: '',
      duration: Math.round(duration ?? 0),
      image: pictures(image),
    };
    const links = { '/relation/delete': { href }, '/relation/move': { href: `${href}?id={movebeforeid}`, templated: true } };
    return { id, behaviour: 'planned', track, ...(editable ? { _links: links } : {}) };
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
  protected playing(): AppSource | null {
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
    const image = pictures(track.image);
    if (this.leader ? !track.duration : this.kind === 'radio') {
      const { title, artist, station = title } = track;
      // The app leaves out a station that has nothing on.
      const live = station === title ? artist || title : [artist, title].filter(Boolean).join(' - ');
      return ['NOW_PLAYING_NET_RADIO', 'playing', { name: station, liveDescription: live, image, stationId: this.trackId(), playQueueItemId: this.trackId() }];
    }
    return [
      'NOW_PLAYING_STORED_MUSIC',
      'playing',
      { name: track.title, artist: track.artist ?? '', album: track.album ?? '', duration: Math.round(track.duration || UNKNOWN_DURATION), trackImage: image, albumImage: image, playQueueId: QUEUE, playQueueItemId: this.itemId() },
    ];
  }

  private progressNews(): News {
    const data = this.track?.duration && this.state !== 'stop' ? { position: Math.round(this.position), totalDuration: Math.round(this.track.duration), playQueueItemId: this.itemId() } : {};
    return ['PROGRESS_INFORMATION', 'playing', { state: this.state, ...data }];
  }

  private queueNews(): News {
    return ['PLAY_QUEUE_CHANGED', 'playing', { revision: this.revision, playQueueId: QUEUE }];
  }

  private itemId(): string {
    return this.item ?? this.trackId();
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
    const { type, item, code, family, software } = this.model;
    const profile = (name: string, path = name) => ({ name: `${name}Profile`, version: 1, _links: { self: { href: `./${path}/` } } });
    return {
      beoDevice: {
        productId: { productType: code, typeNumber: type, serialNumber: serial, itemNumber: item },
        productFamily: family,
        productFriendlyName: this.friendlyName(),
        productImage: [],
        software: { version: software, softwareUpdateProductTypeId: 69 },
        hardware: { version: code, type, item, serial, bom: '', pcb: 'unknown', variant: 'unknown', mac: this.mac.toUpperCase() },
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
          version: this.model.software,
          releaseDescription: { short: '', long: '' },
        },
      },
    };
  }
}

export const listen = (server: Server, port: number, address: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const settle = (error?: Error): void => {
      server.off('error', settle).off('listening', settle);
      if (error) reject(error);
      else resolve();
    };
    server.on('error', settle).on('listening', settle).listen(port, address);
  });

export const shut = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeAllConnections();
  });

export const borrowedId = ({ jid, source }: AppLeader): string => `${source.id}:${jid}`;

const pictures = (url?: string): object[] => (url ? [{ url, size: 'large', mediatype: '' }] : []);

const decoded = (text: string): string | null => {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
};

export type Reply = [status: number, body: object | null];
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
