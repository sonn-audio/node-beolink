import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { WebSocketServer } from 'ws';
import { AppProduct, asRecord, borrowedId, listen, shut, type AppCommand, type AppModel, type AppProductOptions, type AppQueue, type AppSource, type AppState, type AppTrack, type Reply, type UsbSpeakers } from './appproduct.js';

/** The app looks for a CD changer at this item number alone, whatever the type. */
const CONNECT_CORE: AppModel = { type: '3058', item: '1454530', code: 'EZ4', host: 'Beoconnect-Core', family: 'mozart', software: '1.9.0.30523' };
/** The app asks these two of the address of a product, and no others, whatever is announced. */
const API_PORT = 80;
const NEWS_PORT = 9339;
const BEAT = 20_000;

const CHANGER = 'classicsAdapter';
const DISC = `${CHANGER}://CD/`;
/** The app opens the changer for exactly this many. */
const DISCS = [1, 2, 3, 4, 5, 6];
/** How the app calls music of a media server. */
const MEDIA_SERVER = 'dlna';
/** The most of the queue in one answer. The app asks for 20. */
const QUEUE_PAGE = 100;
const REPEAT = { off: 'none', all: 'all', one: 'track' };
const NOWHERE = '00000000-0000-0000-0000-000000000000';
const BUTTONS = [1, 2, 3, 4];
/** Shown whatever comes after it. The app leaves out most other kinds. */
const INPUT = 'lineIn://';

const STATES: Record<AppState, string> = { play: 'started', pause: 'paused', stop: 'idle' };
const COMMANDS = new Map<string, AppCommand>([['play', 'play'], ['pause', 'pause'], ['stop', 'stop'], ['skip', 'next'], ['prev', 'previous']]);

export interface ConnectCoreOptions extends AppProductOptions {
  speakers?: UsbSpeakers;
  /** Only for tests: the app always takes 80 and 9339. */
  apiPort?: number;
  newsPort?: number;
  /** Whether a track of a media server can be played. Without this none can. */
  plays?: (url: string) => boolean;
}

/** Something in the list of the app. `uri` is what the app calls it. */
interface Item {
  uri: string;
  name: string;
  kind: string;
}

type Event = [type: string, data: object];

/**
 * A room of ours as a Beoconnect Core in the B&O app. It does what an `AppProduct` does, and shows a CD changer with
 * its discs, which the app has for this generation of products alone. The price is that the app asks everything of
 * port 80, so there can be one on an address, where nothing else is on that port.
 */
export class ConnectCore extends AppProduct {
  private api: Server | null = null;
  private news: WebSocketServer | null = null;
  private beat: NodeJS.Timeout | null = null;
  private readonly ports: { api: number; news: number };
  private speakers: UsbSpeakers | undefined;
  private readonly plays: ((url: string) => boolean) | undefined;
  private awake = false;
  /** The app gives the changer a name of its own, and does so again as long as it is not kept. */
  private changerName = 'Classics Adapter';
  /** The places in the queue the app was told of, by what it calls them. */
  private places = new Map<string, { id: string; index: number }>();
  /** What the app was last told, by the type of the news. */
  private told = new Map<string, string>();

  constructor(options: ConnectCoreOptions) {
    super(options, CONNECT_CORE);
    this.ports = { api: options.apiPort ?? API_PORT, news: options.newsPort ?? NEWS_PORT };
    this.speakers = options.speakers;
    this.plays = options.plays;
    const { serial, name } = options;
    const { type: tn, item, software: fv } = CONNECT_CORE;
    this.services.push({ name, type: '_bangolufsen._tcp', host: this.host, port: this.ports.api, text: { tn, in: item, sn: serial, fn: name, fv, wa: this.mac } });
  }

  /** Rejects when this process cannot have the two ports the app asks, so a room can be another product instead. */
  static async fits(address: string, ports: number[] = [API_PORT, NEWS_PORT]): Promise<void> {
    for (const port of ports) {
      const server = createServer();
      await take(server, port, address);
      await shut(server);
    }
  }

  override async start(): Promise<void> {
    if (this.api) return;
    const { address } = this.options;
    const api = (this.api = this.webServer());
    try {
      await take(api, this.ports.api, address);
      await this.listenForNews(address);
      await super.start();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  override async stop(): Promise<void> {
    const { api, news } = this;
    this.api = null;
    this.news = null;
    if (this.beat) clearInterval(this.beat);
    this.beat = null;
    this.told.clear();
    await super.stop();
    for (const client of news?.clients ?? []) client.terminate();
    if (news) await new Promise<void>((resolve) => news.close(() => resolve()));
    if (api) await shut(api);
  }

  override setSources(sources: AppSource[]): void {
    const before = JSON.stringify(this.sources);
    super.setSources(sources);
    if (JSON.stringify(sources) !== before) this.push(['WebSocketEventNotification', { value: 'remoteMenuChanged', code: '' }]);
  }

  override setPlaying(playing: Parameters<AppProduct['setPlaying']>[0]): void {
    super.setPlaying(playing);
    if (this.state !== 'stop') this.awake = true;
    this.tellAll();
  }

  override queueChanged(): void {
    super.queueChanged();
    this.push(['WebSocketEventNotification', { value: 'queueHasBeenChanged', code: '' }]);
  }

  override setVolume(level: number, muted = false): void {
    super.setVolume(level, muted);
    this.tellAll();
  }

  override setListeners(others: { available: string[]; playing: string[] }): void {
    const before = this.others.playing;
    super.setListeners(others);
    for (const jid of others.playing) if (!before.includes(jid)) this.push(joined(jid));
    // That news can only add. For who left, the app reads the list again.
    if (before.some((jid) => !others.playing.includes(jid))) this.push(['WebSocketEventNotification', { value: 'beolinkListeners', code: '' }]);
  }

  protected override wentOff(): void {
    super.wentOff();
    this.awake = false;
    this.tellAll();
  }

  protected override ping(page: string): object | null | undefined {
    return page === '/api/v1/state/power' ? this.power() : super.ping(page);
  }

  protected override reply(method: string, path: string, body: string, query: URLSearchParams): Reply {
    if (!path.startsWith('/api/v1/')) return super.reply(method, path, body, query);
    let page: string;
    try {
      page = decodeURIComponent(path.slice('/api/v1/'.length));
    } catch {
      return [400, {}];
    }
    if (method !== 'GET') return this.act(method, page, body, query);
    const answer = this.read(page, query);
    // Without content only where the app expects it: anywhere else an empty answer brings it down.
    return answer === undefined ? [404, {}] : [answer === null ? 204 : 200, answer];
  }

  private async listenForNews(host: string): Promise<void> {
    const news = (this.news = new WebSocketServer({ host, port: this.ports.news, maxPayload: 64 * 1024 }));
    await new Promise<void>((resolve, reject) => {
      news.once('listening', resolve);
      news.once('error', reject);
    });
    news.on('error', () => undefined);
    news.on('connection', (client) => {
      client.on('error', () => undefined);
      // The app asks for nothing here: it shows the last it heard of everything.
      for (const event of [...this.current(), ...this.others.playing.map(joined)]) client.send(line(event));
    });
    this.beat = setInterval(() => news.clients.forEach((client) => client.ping()), BEAT);
    this.beat.unref();
  }

  private push(event: Event): void {
    for (const client of this.news?.clients ?? []) if (client.readyState === client.OPEN) client.send(line(event));
  }

  private tellAll(): void {
    for (const event of this.current()) {
      const text = JSON.stringify(event[1]);
      if (this.told.get(event[0]) === text) continue;
      this.told.set(event[0], text);
      this.push(event);
    }
  }

  private current(): Event[] {
    return [
      ['WebSocketEventPowerState', this.power()],
      ['WebSocketEventVolume', this.loudness()],
      ['WebSocketEventSourceChange', this.describeSource(this.now())],
      ['WebSocketEventPlaybackSource', this.describeSource(this.now())],
      ['WebSocketEventPlaybackState', { value: STATES[this.state] }],
      ['WebSocketEventPlaybackMetadata', this.metadata()],
      ['WebSocketEventPlaybackProgress', this.progress()],
    ];
  }

  private changer(): AppSource | undefined {
    return this.sources.find(({ discs }) => discs);
  }

  private discs(): Item[] {
    return this.changer() ? DISCS.map((disc) => ({ uri: `${DISC}${disc}`, name: `CD ${disc}`, kind: CHANGER })) : [];
  }

  /** What stands in the list, in order: the changer as one, and the sources of other products below our own. */
  private menuItems(): Item[] {
    const changer = this.changer();
    return [
      ...this.sources.filter(({ discs }) => !discs || changer).map((source) => (source === changer ? { uri: CHANGER, name: this.changerName, kind: CHANGER } : { uri: `${INPUT}${source.id}`, name: source.name, kind: 'lineIn' })),
      ...this.borrowed.map((one) => ({ uri: `${INPUT}${hash(borrowedId(one))}`, name: `${one.source.name ?? one.source.id}${one.name ? ` (${one.name})` : ''}`, kind: 'lineIn' })),
    ];
  }

  private playsDisc(): boolean {
    return !!this.source?.discs && this.state !== 'stop' && !this.leader;
  }

  private disc(): number {
    const disc = this.track?.disc ?? 1;
    return DISCS.includes(disc) ? disc : 1;
  }

  private now(): Item | null {
    if (this.state === 'stop') return null;
    // The app takes a room to play along only while this is its source.
    if (this.leader) return { uri: 'beolink', name: this.leader.name ?? this.leader.source.name ?? this.options.name, kind: 'beolink' };
    if (this.playsDisc()) return { uri: `${DISC}${this.disc()}`, name: `CD ${this.disc()}`, kind: CHANGER };
    const { id, name } = this.playing()!;
    // The kind decides on the buttons and on the picture, so it is that of what plays, not that of what was chosen.
    // For music of a media server alone it shows the queue, and lets the user seek.
    return { uri: `${INPUT}${id}`, name, kind: this.kind === 'radio' ? 'netRadio' : this.kind === 'linein' ? 'lineIn' : this.item === null ? 'uriStreamer' : MEDIA_SERVER };
  }

  private describeSource(item: Item | null): object {
    return { id: item?.uri ?? '', name: item?.name ?? '', type: { value: item?.kind ?? 'unknown' }, isEnabled: true, isPlayable: true, isMultiroomAvailable: true, isSeekable: item?.kind === MEDIA_SERVER };
  }

  private metadata(): object {
    const now = this.now();
    const track = now ? this.track : null;
    const discs = this.playsDisc();
    // From the title the app takes every digit for the number of the disc, and falls over one it does not know.
    const bare = track?.title.replace(/\d+/g, '').replace(/\s+/g, ' ').trim();
    const title = discs ? (!bare || track?.title === this.source?.name || /^(track|cd)$/i.test(bare) ? `CD ${this.disc()}` : `CD ${this.disc()} · ${bare}`) : (track?.title ?? '');
    return {
      ...describeTrack({ ...track, title }),
      // The app sees by this that there is another track.
      id: now ? number(JSON.stringify([now.uri, title, track])) : 0,
      queueId: now?.kind === MEDIA_SERVER ? guid(`queue ${this.item}`) : NOWHERE,
      remoteLeader: this.leader && now ? { audioTransport: 'wireless', friendlyName: this.leader.name ?? '', jid: this.leader.jid } : { audioTransport: '', friendlyName: '', jid: '' },
      source: now?.kind ?? '',
      sourceInternalId: now?.uri ?? '',
      uri: now?.uri ?? '',
    };
  }

  private progress(): object {
    return { id: '1', progress: this.state === 'stop' ? 0 : Math.round(this.position), totalDuration: Math.round(this.track?.duration ?? 0) };
  }

  private power(): object {
    return { value: this.awake ? 'on' : 'networkStandby' };
  }

  private loudness(): object {
    return { level: { level: this.level }, maximum: { level: 100 }, default: { level: 20 }, muted: { muted: this.muted } };
  }

  private content({ uri, name, kind }: Item): object {
    return { id: uri, contentUri: uri, label: name, originalLabel: name, available: true, categories: ['music'], source: { id: kind, value: kind } };
  }

  /** The list of the app: what hangs below an item called MUSIC, each pointing at the next. */
  private menu(): object {
    const items = this.menuItems();
    const root = guid('');
    const shared = { available: true, disabled: false, dynamicList: 'none' };
    const top = { id: root, label: 'MUSIC', fixed: true, ...shared, ...(items[0] ? { firstChildMenuItemId: guid(items[0].uri) } : {}), content: { contentUri: '', label: 'MUSIC', categories: ['music'], source: { value: 'lineIn' } } };
    const rest = items.map((item, index) => {
      const next = items[index + 1];
      const id = guid(item.uri);
      return [id, { id, label: item.name, fixed: false, ...shared, parentMenuItemId: root, ...(next ? { nextSiblingMenuItemId: guid(next.uri) } : {}), content: this.content(item), actionList: [{ type: 'triggerContent', contentId: item.uri }] }];
    });
    return Object.fromEntries([[root, top], ...rest]);
  }

  /** The buttons one to four of the app. It shows what is under them only when it gets all four. */
  private presets(): object {
    return Object.fromEntries(
      BUTTONS.map((button) => {
        const item = this.menuItems()[button - 1];
        const shared = { id: String(button), name: `Preset${button}`, sceneList: [] };
        if (!item) return [button, { ...shared, title: '', source: { value: 'unknown' }, actionList: [] }];
        // Not the name the app gives the changer itself.
        const title = item.kind === CHANGER ? (this.changer()?.name ?? item.name) : item.name;
        return [button, { ...shared, title, source: { value: item.kind }, content: this.content(item), actionList: [{ type: 'triggerContent', contentId: item.uri }] }];
      }),
    );
  }

  /** Null when what plays does not come from the queue. */
  private queue(start: number, count: number): AppQueue | null {
    return this.item === null ? null : (this.options.queue?.(start, count) ?? null);
  }

  /** A part of the queue, from its start or from what comes after a place in it. */
  private queueItems(query: URLSearchParams): object[] {
    const count = Math.min(QUEUE_PAGE, Math.max(1, Number(query.get('count')) || QUEUE_PAGE));
    const after = query.get('after_id');
    const last = after ? this.placeOf(after) : null;
    if (after && !last) return [];
    const start = last ? last.index + 1 : 0;
    return (this.queue(start, count)?.items ?? []).map((item, offset) => {
      const queueId = guid(`queue ${item.id}`);
      this.places.set(queueId, { id: item.id, index: start + offset });
      return { ...describeTrack(item), id: number(item.id), queueId, source: MEDIA_SERVER, sourceInternalId: queueId, uri: '' };
    });
  }

  /** What the app means by an id it was given, and where that is by now. */
  private placeOf(queueId: string): { id: string; index: number } | null {
    const place = this.places.get(queueId);
    if (place && this.queue(place.index, 1)?.items[0]?.id === place.id) return place;
    this.places.clear();
    const total = this.queue(0, 0)?.total ?? 0;
    for (const [index, { id }] of (this.queue(0, total)?.items ?? []).entries()) this.places.set(guid(`queue ${id}`), { id, index });
    return this.places.get(queueId) ?? null;
  }

  private editQueue(method: string, page: string, sent: Record<string, unknown>, query: URLSearchParams): Reply | null {
    if (method === 'POST' && page === '') {
      const { uri, index, startNowFromPosition, metadata, type } = sent;
      if (typeof uri !== 'string' || type !== 'track' || !this.plays?.(uri)) return [400, {}];
      const { title, artistName } = asRecord(metadata);
      this.emit('queue', {
        action: 'add',
        url: uri,
        title: typeof title === 'string' ? title : '',
        artist: typeof artistName === 'string' ? artistName : '',
        index: typeof index === 'number' ? Math.max(0, Math.floor(index)) : 0,
        // The number in it is the place in the queue once more.
        play: typeof startNowFromPosition === 'number',
      });
      return [204, null];
    }
    if (method === 'POST' && page === '/clear') {
      this.emit('queue', { action: 'clear' });
      return [201, {}];
    }
    if (method === 'POST' && page === '/start') {
      const place = typeof sent['id'] === 'string' ? this.placeOf(sent['id']) : null;
      if (place) this.emit('queue', { action: 'play', id: place.id });
      else if (sent['id']) return [400, {}];
      else this.emit('command', 'play');
      return [201, {}];
    }
    if (method === 'PUT' && page === '/settings') {
      const { shuffle, repeat } = this.queueSettings();
      if (typeof sent['shuffle'] === 'boolean' && sent['shuffle'] !== shuffle) this.emit('command', 'shuffle');
      if (typeof sent['repeat'] === 'string' && (sent['repeat'] === 'none') !== (repeat === 'none')) this.emit('command', 'repeat');
      return [204, null];
    }
    if (method === 'POST' && page === '/move') {
      const place = this.placeOf(query.get('id') ?? '');
      const to = Number(query.get('index') ?? NaN);
      if (!place || !Number.isInteger(to) || to < 0) return [400, {}];
      // The app tells the place it is to have, which counts without the one that moves.
      const before = this.queue(to > place.index ? to + 1 : to, 1)?.items[0]?.id ?? null;
      if (to !== place.index) this.emit('queue', { action: 'move', id: place.id, before });
      return [204, null];
    }
    if (method === 'DELETE') {
      const place = this.placeOf(page.slice(1));
      if (!place) return [400, {}];
      this.emit('queue', { action: 'remove', id: place.id });
      return [204, null];
    }
    return null;
  }

  private queueSettings(): { consume: boolean; gapless: boolean; repeat: string; shuffle: boolean } {
    const queue = this.queue(0, 0);
    return { consume: false, gapless: true, repeat: REPEAT[queue?.repeat ?? 'off'], shuffle: queue?.shuffle ?? false };
  }

  /** Undefined when there is no such page, null for one without content. */
  private read(page: string, query: URLSearchParams): object | null | undefined {
    if (Object.hasOwn(FIXED, page)) return FIXED[page];
    switch (page) {
      case 'product/info':
        return this.info();
      case 'classics-adapter':
        return this.changer() ? { firmwareVersion: '1.0.5', protocolVersion: 1, serialNumber: this.options.serial, state: 'ready', wifiMacAddress: this.mac.toUpperCase() } : undefined;
      case 'remote':
        return this.menu();
      case 'content':
        return Object.fromEntries([...this.discs(), ...this.menuItems().filter(({ kind }) => kind !== CHANGER)].filter(({ uri }) => uri.startsWith(query.get('startWith') ?? '')).map((item) => [item.uri, this.content(item)]));
      case 'content/active': {
        const now = this.now();
        return now ? { id: now.uri, content: this.content(now) } : undefined;
      }
      case 'playback/sources':
        return { items: [...this.discs(), ...this.menuItems().filter(({ kind }) => kind !== CHANGER)].map((item) => this.describeSource(item)) };
      case 'playback/sources/active':
        return this.describeSource(this.now());
      case 'playback/state':
        return { state: { value: STATES[this.state] }, source: this.describeSource(this.now()), progress: this.progress(), metadata: this.metadata() };
      case 'playback/queue':
        return { items: this.queueItems(query) };
      case 'playback/queue/count':
        return { count: this.queue(0, 0)?.total ?? 0 };
      case 'playback/queue/settings':
        return this.queueSettings();
      case 'state':
        return { power: this.power(), volume: this.loudness() };
      case 'state/power':
        return this.power();
      case 'sound/volume':
        return this.loudness();
      case 'sound/volume/level':
        return { level: this.level };
      case 'sound/volume/mute':
        return { muted: this.muted };
      case 'setup/presets':
        return this.presets();
      case 'network':
        return {
          activeInterface: 'wired',
          wired: { isActive: true, ipInfo: { ipAddress: this.options.address, isDhcp: true } },
          wireless: { isActive: false, autoPowerSave: false, ipInfo: { ipAddress: '', isDhcp: true }, networkInfo: { ssid: '', quality: 'none' } },
        };
      case 'speakerlink/association':
        return { name: this.options.name, type: 'standalone', supported: ['standalone'], secondaries: [], primary: { name: '', channel: 'left' }, secondary: { name: '', channel: 'left', ipAddress: '', serialNumber: '' } };
      case 'output/speakers':
        return this.speakers && { items: this.pair(this.speakers) };
      case 'output/supported-speakers':
        return this.speakers && { items: [this.speakers.type] };
      case 'sound/speakergroup':
        return this.speakers && { items: [SPEAKER_GROUP] };
      case 'sound/speakergroup/active':
        return this.speakers && SPEAKER_GROUP;
      case `sound/speakergroup/${SPEAKER_GROUP.id}`:
        return this.speakers && { ...SPEAKER_GROUP, items: this.pair(this.speakers).map(({ id, type }, index) => ({ id, type, friendlyName: '', role: this.speakers?.linked ? ROLES[index] : NO_ROLE, distance: 0, gain: 0, redirectionLevel: 0, selectedOutput: id })) };
      case 'beolink/self':
        return { jid: this.jid, friendlyName: this.options.name };
      case 'beolink/listeners':
        return this.leader ? [] : this.others.playing.map((jid) => ({ jid, audioTransport: 'wireless' }));
      case 'beolink/available-listeners':
        return [...new Set([...this.others.playing, ...this.others.available])].map((jid) => ({ jid }));
      case 'beolink/audioleader':
        if (this.leader && this.state !== 'stop') return { jid: this.leader.jid, friendlyName: this.leader.name ?? '', audioTransport: 'wireless' };
        return this.others.playing.length ? { jid: this.jid, friendlyName: this.options.name, audioTransport: 'wireless' } : null;
      default:
        return undefined;
    }
  }

  /** The app takes one status for done, a different one for each. */
  private act(method: string, page: string, body: string, query: URLSearchParams): Reply {
    const sent = parse(body);
    if (/^playback\/queue(\/|$)/.test(page)) return this.editQueue(method, page.slice('playback/queue'.length), sent, query) ?? [404, {}];
    if (page === 'playback/seek') {
      const position = Number(query.get('position_ms') ?? NaN);
      if (!(position >= 0)) return [400, {}];
      this.emit('seek', position / 1000);
      return [204, null];
    }
    const command = COMMANDS.get(/^playback\/command\/(\w+)$/.exec(page)?.[1] ?? '');
    if (command) {
      this.emit('command', command);
      return [200, {}];
    }
    const [, chosen] = /^playback\/sources\/active\/(.+)$/.exec(page) ?? /^content\/(.+)\/trigger$/.exec(page) ?? (method === 'POST' ? (/^content-trigger\/(.+)$/.exec(page) ?? []) : []);
    if (chosen) return [this.choose(chosen) ? 200 : 404, {}];
    const preset = /^playback\/preset\/(\d+)\/trigger$/.exec(page)?.[1];
    if (preset) return [this.choose(this.menuItems()[Number(preset) - 1]?.uri ?? '') ? 200 : 404, {}];

    if (/^sound\/volume(\/(level|mute))?$/.test(page)) {
      const level = asRecord(sent['level'])['level'] ?? sent['level'];
      const muted = asRecord(sent['muted'])['muted'] ?? sent['muted'];
      if (typeof level === 'number') this.emit('level', Math.round(Math.min(100, Math.max(0, level))));
      if (typeof muted === 'boolean') this.emit('muted', muted);
      return [201, this.loudness()];
    }
    if (page === 'state/standby' || (page === 'state/power' && sent['value'] !== 'on')) {
      this.awake = false;
      this.emit('off');
      this.tellAll();
      return [200, {}];
    }
    if (page === 'state/power') {
      this.awake = true;
      this.tellAll();
      return [200, {}];
    }
    if (page.startsWith('beolink/')) return this.group(page);
    if (this.speakers && page === `sound/speakergroup/${SPEAKER_GROUP.id}`) {
      const items = Array.isArray(sent['items']) ? sent['items'].map(asRecord) : [];
      if (!this.speakers.linked && items.some(({ role }) => typeof role === 'string' && role !== NO_ROLE)) {
        this.speakers = { ...this.speakers, linked: true };
        this.emit('speakers', this.speakers);
      }
      return [202, {}];
    }

    if (page.startsWith('remote/')) {
      const name = sent['label'];
      if (page === `remote/${guid(CHANGER)}` && typeof name === 'string' && name) this.changerName = name.slice(0, 60);
      return [200, {}];
    }
    // The names of the discs and of a room are not the app's to change, but refusing it ends the adding.
    if (page.startsWith('content-trigger/')) return [200, {}];
    if (page === 'product/info/friendlyname') return [204, null];
    if (page === 'setup/allowuserdataupload') return [201, { allowed: false }];
    if (/^softwareupdate\/(download|install)$/.test(page)) return [201, {}];
    if (page === 'sound/listening-modes') return [201, { href: `./${String(sent['id'] ?? 1)}` }];
    return [404, {}];
  }

  private group(page: string): Reply {
    const [, what, jid] = /^beolink\/(\w+)(?:\/(.+))?$/.exec(page) ?? [];
    if (what === 'leave' && this.leader) {
      this.emit('off');
      return [202, {}];
    }
    if (what === 'expand' || what === 'unexpand') {
      const { available, playing } = this.others;
      const known = what === 'expand' ? [...available, ...playing] : playing;
      const meant = jid ? known.filter((one) => one === jid) : known;
      for (const one of meant) this.emit(what === 'expand' ? 'join' : 'leave', one);
      if (meant.length) return [202, {}];
    }
    return [404, { error: 'Remote device not found' }];
  }

  /** The app names a choice by its address, or by its place in the list. */
  private choose(what: string): boolean {
    const uri = this.menuItems().find((item) => guid(item.uri) === what)?.uri ?? what;
    const changer = this.changer();
    if (changer && uri === CHANGER) {
      // It plays already: the app only goes back to it.
      if (!this.playsDisc()) this.emit('source', changer.id);
      return true;
    }
    const disc = uri.startsWith(DISC) ? Number(uri.slice(DISC.length)) : 0;
    if (changer && DISCS.includes(disc)) {
      this.emit('disc', changer.id, disc);
      return true;
    }
    const id = uri.startsWith(INPUT) ? uri.slice(INPUT.length) : null;
    const borrowed = this.borrowed.find((one) => hash(borrowedId(one)) === id);
    if (borrowed) this.emit('borrow', borrowed);
    else if (this.sources.some((source) => source.id === id)) this.emit('source', id!);
    else return false;
    return true;
  }

  /**
   * The left and the right one. The app takes the serial number from the third part of the id, and the side from the
   * last. A part that is too short for one leaves the pair from being linked twice.
   */
  private pair({ type, serial }: UsbSpeakers): { id: string; type: string }[] {
    return ROLES.map((_, index) => ({
      id: `usb_speaker_${index ? 2 : serial}_${index}`,
      type,
      typeId: type,
      friendlyName: type,
      outputType: 'usb',
      status: 'online',
      serialNumber: index ? '' : serial,
      // One that is configurable takes the place of the picture that was chosen for the product.
      isConfigurable: false,
      isDeleteable: false,
      firmwareUpdateAvailable: false,
      firmwareVersion: '',
      macAddress: '',
      speakerGroups: [SPEAKER_GROUP.id],
      wisaModelName: '',
    }));
  }

  private info(): object {
    const { name, serial } = this.options;
    const { type, item, software: version } = this.model;
    return {
      apple: { homeApp: false },
      bootloader: { version },
      componentVersions: { items: [{ component: 'SW', version }] },
      encryptionInfo: { algorithm: '', keyLength: 0, publicKey: '' },
      fep: { version: '' },
      name: { friendlyName: name },
      pcbRevisions: { items: [] },
      powerDelivery: { version: '1.0' },
      production: {
        hardwareRevision: '-',
        itemNumber: item,
        macAddresses: { macAddresses: [{ name: 'ethernet', mac: this.mac }] },
        productDefaultName: 'Beoconnect Core',
        productionSite: 'sonn',
        productionTimestamp: '2024-01-01T00:00:00Z',
        serialNumber: serial,
        typeNumber: type,
        wifiCountryCode: 'NL',
      },
      touch: { version: '' },
      // The app reads all of this without a look at what sort of product it is.
      tv: { edid: { name: '', year: 0 }, lge: { country: '', countryGroup: '', deviceId: '', firmwareVersion: '', language: '', screenSize: 0, webOsDialect: '' } },
    };
  }
}

const ROLES = ['LeftFront', 'RightFront'];
/** Speakers with this one are what the app wants to set up. */
const NO_ROLE = 'None';
const SPEAKER_GROUP = { id: guid('speakers'), friendlyName: 'Stereo', isDeleteable: false };

/** What is the same for every room. */
const FIXED: Record<string, object> = {
  'content-triggers': { items: [] },
  'state/microphones': { microphoneState: { value: 'off' }, microphoneSwitchState: { value: 'off' } },
  'sound/volume/settings': { default: { level: 20 }, maximum: { level: 100 } },
  'sound/features': {},
  'sound/settings/roomCompensation': {},
  'sound/settings/adjustments': { advancedBeamforming: 0, ambience: 0, bass: 0, directivity: 'omni', ecoMode: false, fadein: false, loudness: false, treble: 0 },
  'sound/settings/toneTouch': { x: 0, y: 0, z: 0 },
  'output/beosound-shape/status': { state: 'notUsed', soundProfile: {} },
  'beolink/enabled': { value: true },
  'beolink/peers': [],
  softwareupdate: { softwareVersion: CONNECT_CORE.software, availableUpdate: '', state: { value: 'noUpdatesAvailable', secondsRemaining: 0 }, updateProgress: 0, updateType: 'none' },
  'softwareupdate/settings': { automaticUpdate: false },
  'setup/linein': { enabled: true },
  'setup/enableusagereport': { enabled: false },
  'setup/allowuserdataupload': { allowed: false },
  hdmi: { items: [] },
  scenes: {},
  alarms: {},
  timers: {},
  'cast/tos-accepted': { accepted: true },
  'cast/version': { version: '1.56.500000' },
  'proximity/settings': { disabled: true },
  'speakerlink/role': { role: 'none', desired: 'none', channel: 'all', primary: '' },
};

const take = (server: Server, port: number, address: string): Promise<void> =>
  listen(server, port, address).catch((error: NodeJS.ErrnoException) => {
    // macOS lets anyone have a port this low, but only on all addresses at once.
    if (error.code !== 'EACCES' || process.platform !== 'darwin') throw error;
    return listen(server, port, '0.0.0.0');
  });

const line = ([eventType, eventData]: Event): string => JSON.stringify({ eventType, eventData });

const joined = (jid: string): Event => ['WebSocketEventBeolinkJoinResult', { jid, status: 'joined', type: 'expand', error: 'ok', requestID: randomUUID() }];

const hash = (text: string): string => createHash('sha1').update(text).digest('hex').slice(0, 16);

const number = (text: string): number => parseInt(hash(text).slice(0, 7), 16);

function describeTrack(track: Partial<AppTrack>): object {
  const duration = Math.round(track.duration ?? 0);
  return {
    title: track.title ?? '',
    artistName: track.artist ?? '',
    albumName: track.album ?? '',
    organization: track.station ?? '',
    track: track.number ?? 1,
    trackCount: 1,
    totalDuration: duration,
    totalDurationSeconds: duration,
    // In the queue the app looks for the medium one, elsewhere for the large one.
    art: track.image ? ['small', 'medium', 'large'].map((size) => ({ hasLocalImage: false, key: '', size, url: track.image })) : [],
    bitdepth: 16,
    bitrate: 1411,
    samplerate: 44_100,
    containerName: '',
    encoding: 'pcm',
    genre: '',
    inputChannels: '2',
    outputChannels: '2',
    isExplicit: false,
    remoteLeader: { audioTransport: '', friendlyName: '', jid: '' },
    remoteSource: '',
    tags: [],
  };
}

/** The app wants a GUID for a place in the list, and the same one every time. */
function guid(uri: string): string {
  return createHash('sha1').update(`menu ${uri}`).digest('hex').replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-4$3-8$4-$5');
}

function parse(body: string): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(body));
  } catch {
    return {};
  }
}
