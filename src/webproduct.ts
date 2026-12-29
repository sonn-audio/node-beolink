import { EventEmitter } from 'node:events';
import { readNews, readSources, type ProductNews, type ProductSource } from './news.js';

const PORT = 8080;
const TIMEOUT = 5000;
const RETRY_LEAST = 200;
const RETRY_MOST = 2000;
/** Asked for in seconds, as the app does: without it a product closes the connection after five minutes. */
const KEEP_OPEN = 86_400;
/** After it was given a level, a product may still tell of the levels before that for this long. */
const LEVEL_SETTLES = 1000;
/** The app itself fills a queue in parts, with a breath in between. */
const QUEUE_PART = 25;
const QUEUE_BREATH = 100;
/** A connection that is this long silent has gone without a word. */
const SILENCE = 90_000;

/** Paths below `/BeoZone/Zone`. */
const COMMANDS = {
  play: 'Stream/Play',
  pause: 'Stream/Pause',
  stop: 'Stream/Stop',
  next: 'Stream/Forward',
  previous: 'Stream/Backward',
  join: 'Device/OneWayJoin',
  leave: 'Device/OneWayLeave',
  repeat: 'List/Repeat',
  shuffle: 'List/Shuffle',
} as const;

export type ProductCommand = keyof typeof COMMANDS;

/** Something in the queue of a product, which fetches it from `url` itself when it is chosen there. */
export interface QueueTrack {
  url: string;
  title: string;
  artist?: string;
  /** Address of a picture. */
  image?: string;
  /** In seconds. */
  duration?: number;
}

interface ProductEvents {
  /** What plays, how far it is, and how loud. After `start` it begins with how things are now. */
  news: [ProductNews];
  online: [];
  /** The connection was lost, or could not be made. It is tried again after `retryMs`. */
  offline: [{ reason: string; retryMs: number }];
}

/**
 * One product, over its own web interface (TCP 8080): what it plays, its volume, and its controls. It needs no
 * place on the BeoLink network and works for whatever the product plays, also when that does not come from here.
 */
export class WebProduct extends EventEmitter<ProductEvents> {
  /** The last level the product told or was given. */
  level: number | null = null;
  /** The top of its scale, once the product has told it. */
  maximum: number | null = null;
  /** The level it was last given here, and when (`Date.now()`). */
  asked: { level: number; at: number } | null = null;
  private abort: AbortController | null = null;
  private retry: NodeJS.Timeout | null = null;
  private failures = 0;
  /** What plays, of a product that numbers it. */
  private item: string | undefined;
  private wanted: number | null = null;
  private setting: Promise<void> | null = null;

  /** `address` is a host, a host with a port, or a URL; or tells which it is now, for a product that can move. */
  constructor(private readonly address: string | (() => string)) {
    super();
  }

  /** Such as `http://192.168.1.20:8080`. */
  get origin(): string {
    const address = typeof this.address === 'string' ? this.address : this.address();
    const { protocol, host, port } = new URL(/^https?:\/\//i.test(address) ? address : `http://${address}`);
    return `${protocol}//${host}${port ? '' : `:${PORT}`}`;
  }

  /** Listens to the product, until `stop`. */
  start(): void {
    if (!this.abort) void this.listen();
  }

  stop(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.abort?.abort();
    this.abort = null;
    this.failures = 0;
  }

  async command(command: ProductCommand, parameter?: string): Promise<void> {
    await this.request('POST', `${COMMANDS[command]}${parameter ? `/${encodeURIComponent(parameter)}` : ''}`);
  }

  /** What can be chosen on the product and is its own. What is `shareable`, a room can `listen` to. */
  async sources(): Promise<ProductSource[]> {
    return readSources(await (await this.request('GET', 'Sources')).json());
  }

  /** Has the product play a source, by its `id` in `sources`. It goes on when it was off. */
  async choose(id: string): Promise<void> {
    await this.request('POST', 'ActiveSources', { primaryExperience: { source: { id } } });
  }

  /** Has another product play along with what this one plays, as multiroom in the app does. */
  async takeAlong(jid: string): Promise<void> {
    await this.request('POST', 'ActiveSources/primaryExperience', { listener: { jid } });
  }

  /** Has the product stop what it plays. What it only plays along with goes on without it. */
  async letGo(): Promise<void> {
    await this.request('DELETE', 'ActiveSources/primaryExperience');
  }

  /**
   * Puts these in the queue of the product, in place of what is there, and gives the id each of them got. What it
   * plays from elsewhere goes on. A product goes through its queue without end when nothing answers at the addresses.
   */
  async setQueue(tracks: QueueTrack[]): Promise<string[]> {
    await this.request('DELETE', 'PlayQueue/');
    const ids: string[] = [];
    for (let at = 0; at < tracks.length; at += QUEUE_PART) {
      if (at) await new Promise((resolve) => setTimeout(resolve, QUEUE_BREATH));
      const part = tracks.slice(at, at + QUEUE_PART);
      const response = await this.request('POST', 'PlayQueue/', { playQueueItem: part.map(queueItem) }, true);
      const { playQueue } = (await response.json()) as { playQueue?: { playQueueItem?: Array<{ id?: unknown }> } };
      const given = (playQueue?.playQueueItem ?? []).map(({ id }) => String(id ?? ''));
      if (given.length !== part.length || given.includes('')) throw new Error('the product did not take the queue');
      ids.push(...given);
    }
    return ids;
  }

  /** Empties the queue of the product. With `ids`, only when something of those is still in it. */
  async clearQueue(ids?: Iterable<string>): Promise<void> {
    if (ids) {
      const { playQueue } = (await (await this.request('GET', 'PlayQueue/?offset=-100&count=200')).json()) as { playQueue?: { playQueueItem?: Array<{ id?: string }> } };
      const ours = new Set(ids);
      if (!playQueue?.playQueueItem?.some(({ id }) => id !== undefined && ours.has(id))) return;
    }
    await this.request('DELETE', 'PlayQueue/');
  }

  /** Within the scale of the product. Of levels that follow each other quickly only the last is sure to be sent. */
  async setLevel(level: number): Promise<void> {
    if (this.maximum === null) await this.readLevel();
    this.wanted = this.within(level);
    await (this.setting ??= this.sendLevel());
  }

  /** Up or down from where it is, up to `most`. */
  async stepLevel(by: number, most = Infinity): Promise<void> {
    if (this.level === null) await this.readLevel();
    await this.setLevel(Math.min(most, (this.wanted ?? this.settling ?? this.level!) + by));
  }

  /** The level it is going to, just after it was given. */
  private get settling(): number | null {
    return this.asked && Date.now() - this.asked.at < LEVEL_SETTLES ? this.asked.level : null;
  }

  private within(level: number): number {
    return Math.min(this.maximum ?? 100, Math.max(0, Math.round(level)));
  }

  private async sendLevel(): Promise<void> {
    try {
      let sent: number | null = null;
      while (this.wanted !== null && this.wanted !== sent) {
        sent = this.wanted;
        this.asked = { level: sent, at: Date.now() };
        await this.request('PUT', 'Sound/Volume/Speaker/Level', { level: sent });
        this.level = sent;
        this.asked = { level: sent, at: Date.now() };
      }
    } finally {
      this.wanted = null;
      this.setting = null;
    }
  }

  /** Asks the product for its level and the top of its scale. */
  async readLevel(): Promise<number> {
    const speaker = (await (await this.request('GET', 'Sound/Volume/Speaker')).json()) as { speaker?: unknown };
    const news = readNews({ type: 'VOLUME', data: speaker.speaker ? speaker : { speaker } }, this.origin);
    if (news?.type !== 'volume') throw new Error('the product did not tell its level');
    this.hear(news);
    return news.level;
  }

  private async request(method: string, path: string, body?: object, isRead = method === 'GET'): Promise<Response> {
    const response = await fetch(`${this.origin}/BeoZone/Zone/${path}`, {
      method,
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (!response.ok) throw new Error(`http ${response.status}`);
    // Read to the end, so the connection can be used again.
    if (!isRead) await response.arrayBuffer();
    return response;
  }

  private async listen(): Promise<void> {
    const abort = new AbortController();
    this.abort = abort;
    let reason = 'the product closed the connection';
    const quiet = () =>
      setTimeout(() => {
        reason = 'the product was silent for too long';
        abort.abort();
      }, SILENCE);
    let silence = quiet();
    try {
      const response = await fetch(`${this.origin}/BeoNotify/Notifications?timeout=${KEEP_OPEN}`, { signal: abort.signal });
      if (!response.ok || !response.body) throw new Error(`http ${response.status}`);
      this.item = undefined;
      this.emit('online');
      const decoder = new TextDecoder();
      let rest = '';
      for await (const chunk of response.body) {
        clearTimeout(silence);
        silence = quiet();
        this.failures = 0;
        const lines = (rest + decoder.decode(chunk as Uint8Array, { stream: true })).split('\n');
        rest = lines.pop()!;
        for (const line of lines) if (this.abort === abort) this.read(line);
      }
    } catch (error) {
      if (!abort.signal.aborted) reason = (error as Error).message;
    } finally {
      clearTimeout(silence);
    }
    if (this.abort !== abort) return;
    const retryMs = Math.min(RETRY_MOST, RETRY_LEAST * 2 ** Math.min(5, this.failures++));
    this.retry = setTimeout(() => void this.listen(), retryMs);
    this.emit('offline', { reason, retryMs });
  }

  private read(line: string): void {
    if (!line.trim()) return;
    let news: ProductNews | null;
    try {
      news = readNews(JSON.parse(line), this.origin);
    } catch {
      return; // not a notification
    }
    if (news && !this.isPast(news)) this.hear(news);
  }

  /** The time of what played before can still come after the news of what plays now. */
  private isPast(news: ProductNews): boolean {
    if (news.type === 'source' || news.type === 'ended') this.item = undefined;
    else if (news.type === 'track' || news.type === 'station') this.item = news.item;
    else if (news.type === 'progress') return news.state !== 'stop' && !!news.item && !!this.item && news.item !== this.item;
    return false;
  }

  private hear(news: ProductNews): void {
    if (news.type === 'volume') {
      this.level = news.level;
      this.maximum = news.maximum ?? this.maximum;
    }
    this.emit('news', news);
  }
}

/** As the app puts in what it finds on a media server. */
function queueItem({ url, title, artist, image, duration = 0 }: QueueTrack): object {
  return {
    behaviour: 'planned',
    track: {
      id: url,
      name: title,
      // Refused without `dlna`.
      artist: artist ? [{ id: artist, name: artist, nameNormalized: artist.toLowerCase(), image: [], dlna: { id: artist } }] : [],
      trackNumber: 0,
      duration: Math.round(duration),
      dlna: { id: url, url },
      image: image ? [{ url: image, size: 'large', mediatype: 'image/jpg' }] : [],
    },
  };
}
