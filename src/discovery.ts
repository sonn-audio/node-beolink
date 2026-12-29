import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';
import { A, ANY, decode, encode, nameKey, PTR, SRV, TXT, type DnsRecord, type Name, type Question } from './dns.js';
import { hostOf, jidOf, type Product } from './product.js';

/** Where products are found, and where we are made known. */
export interface Discovery {
  start(): Promise<void>;
  stop(): Promise<void>;
  announce(product: Product, port: number): void;
  withdraw(product: Product): void;
  /** The address of a product, or undefined when it is not on the network. */
  find(jid: string): { address: string; port: number } | undefined;
  /** The jids of the other products on the network. */
  products(): string[];
  /** The jid of the product that keeps the shared configuration. */
  keeper(): string | undefined;
}

/** Something to be found on the network, under a name of its own. */
export interface Service {
  name: string;
  /** Such as `_beoremote._tcp`. */
  type: string;
  host: string;
  port: number;
  text?: Record<string, string>;
}

/** Makes services known. */
export interface Publisher {
  start(): Promise<void>;
  publish(service: Service): void;
  unpublish(service: Service): void;
}

const GROUP = '224.0.0.251';
const PORT = 5353;
const TTL = 120;
const BEOCORE = ['_beocore', '_tcp', 'local'];
const BEOCONFIG = ['_beoconfig', '_tcp', 'local'];
const SERVICES = ['_services', '_dns-sd', '_udp', 'local'];
const ASK_AFTER = [0, 1000, 3000, 10_000];
const ASK_EVERY = 60_000;

/** mDNS on one network interface, given by our address on it. */
export class MdnsDiscovery implements Discovery, Publisher {
  private socket: Socket | null = null;
  private readonly own = new Map<string, DnsRecord[]>();
  private readonly seen = new Map<string, { record: DnsRecord; until: number }>();
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly address: string) {}

  async start(): Promise<void> {
    if (this.socket) return;
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(PORT, () => {
        socket.off('error', reject);
        resolve();
      });
    });
    socket.on('error', () => undefined);
    socket.addMembership(GROUP, this.address);
    socket.setMulticastInterface(this.address);
    socket.setMulticastTTL(255);
    socket.setMulticastLoopback(true);
    socket.on('message', (data, from) => this.receive(data, from));
    this.socket = socket;
    const ask = () => this.send([{ name: BEOCORE, type: PTR }, { name: BEOCONFIG, type: PTR }], []);
    this.timers = [...ASK_AFTER.map((after) => setTimeout(ask, after)), setInterval(ask, ASK_EVERY)];
    for (const records of this.own.values()) this.tell(records);
  }

  async stop(): Promise<void> {
    const { socket } = this;
    if (!socket) return;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    this.send([], farewell([...this.own.values()].flat()));
    this.socket = null;
    await new Promise<void>((resolve) => setTimeout(() => socket.close(() => resolve()), 50));
  }

  announce(product: Product, port: number): void {
    const jid = jidOf(product);
    const instance = [jid, ...BEOCORE];
    const host = hostOf(product).split('.');
    const records: DnsRecord[] = [
      { name: BEOCORE, type: PTR, ttl: TTL, target: instance },
      { name: instance, type: SRV, ttl: TTL, port, target: host },
      {
        name: instance,
        type: TXT,
        ttl: TTL,
        // `ver` stands for the features we state on a connection. It is the value the real products give for theirs.
        text: { txtvers: '1', ver: 'dSsQBJenapvOryzvtU90IM7SI+o=', node: 'beocore', name: product.name, jid, hash: 'sha-1' },
      },
      { name: host, type: A, ttl: TTL, address: this.address },
    ];
    this.own.set(jid, records);
    this.tell(records);
  }

  withdraw(product: Product): void {
    const jid = jidOf(product);
    const records = this.own.get(jid);
    if (!records) return;
    this.own.delete(jid);
    this.send([], farewell(records));
  }

  publish({ name, type, host, port, text = {} }: Service): void {
    const service = [...type.split('.'), 'local'];
    const instance = [name, ...service];
    const target = host.split('.');
    this.unpublish({ name, type });
    const records: DnsRecord[] = [
      { name: service, type: PTR, ttl: TTL, target: instance },
      { name: instance, type: SRV, ttl: TTL, port, target },
      { name: instance, type: TXT, ttl: TTL, text },
      { name: target, type: A, ttl: TTL, address: this.address },
    ];
    this.own.set(serviceKey(name, type), records);
    this.tell(records);
  }

  unpublish({ name, type }: Pick<Service, 'name' | 'type'>): void {
    const records = this.own.get(serviceKey(name, type));
    if (!records) return;
    this.own.delete(serviceKey(name, type));
    this.send([], farewell(records));
  }

  find(jid: string): { address: string; port: number } | undefined {
    const service = this.services().find(({ name }) => plainJid(name[0]!) === jid);
    if (!service) return undefined;
    const host = this.lookup(service.target, A);
    return host?.type === A ? { address: host.address, port: service.port } : undefined;
  }

  products(): string[] {
    return [...new Set(this.services().map(({ name }) => plainJid(name[0]!)))].filter((jid) => !this.own.has(jid) && this.find(jid));
  }

  private services(): Extract<DnsRecord, { type: typeof SRV }>[] {
    const now = Date.now();
    return [...this.seen.values()].flatMap(({ record, until }) =>
      until > now && record.type === SRV && nameKey(record.name.slice(1)) === nameKey(BEOCORE) ? [record] : [],
    );
  }

  keeper(): string | undefined {
    const service = this.lookup(BEOCONFIG, PTR);
    if (service?.type !== PTR) return undefined;
    const about = this.lookup(service.target, TXT);
    return about?.type === TXT ? about.text['jid'] : undefined;
  }

  private lookup(name: Name, type: number): DnsRecord | undefined {
    const key = `${type} ${nameKey(name)}`;
    const found = this.seen.get(key);
    if (found && found.until > Date.now()) return found.record;
    this.seen.delete(key);
    return undefined;
  }

  /** Whether we need to ask again before the next round, as what we know runs out by then. */
  private runsOut(name: Name, type: number): boolean {
    const found = this.seen.get(`${type} ${nameKey(name)}`);
    return !found || found.until < Date.now() + ASK_EVERY + 5000;
  }

  private tell(records: DnsRecord[]): void {
    this.send([], records);
    // Said twice: a single packet can get lost.
    this.timers.push(setTimeout(() => this.send([], records.filter((r) => [...this.own.values()].some((own) => own.includes(r)))), 1000));
  }

  private send(questions: Question[], records: DnsRecord[], to?: { address: string; port: number; id: number }): void {
    if (!this.socket || (!questions.length && !records.length)) return;
    const packet = encode({ id: to?.id ?? 0, response: records.length > 0, questions, records });
    this.socket.send(packet, to?.port ?? PORT, to?.address ?? GROUP, () => undefined);
  }

  private receive(data: Buffer, from: RemoteInfo): void {
    const message = decode(data);
    if (!message) return;
    if (message.response) {
      this.learn(message.records);
      return;
    }
    const answers = this.answers(message.questions);
    if (!answers.length) return;
    // A question from another port comes from a simple resolver, which wants the answer itself.
    if (from.port !== PORT) this.send(message.questions, answers, { address: from.address, port: from.port, id: message.id });
    else this.send([], answers);
  }

  private answers(questions: Question[]): DnsRecord[] {
    const found = new Set<DnsRecord>();
    for (const { name, type } of questions) {
      const key = nameKey(name);
      if (key === nameKey(SERVICES) && this.own.size && (type === PTR || type === ANY)) {
        const types = new Map([...this.own.values()].flat().flatMap((r) => (r.type === PTR ? [[nameKey(r.name), r.name] as const] : [])));
        for (const target of types.values()) found.add({ name: SERVICES, type: PTR, ttl: TTL, target });
      }
      for (const records of this.own.values()) {
        const hits = records.filter((r) => nameKey(r.name) === key && (type === ANY || type === r.type));
        // Who asks for the service needs the rest as well.
        for (const record of hits.some((r) => r.type === PTR) ? records : hits) found.add(record);
      }
    }
    return [...found];
  }

  private learn(records: DnsRecord[]): void {
    const missing: Question[] = [];
    for (const record of records) {
      const service = [BEOCORE, BEOCONFIG].some((type) => nameKey(record.name.slice(-3)) === nameKey(type));
      if (!service && record.type !== A) continue;
      if (record.type === A && !this.isTarget(record.name) && !records.some((r) => r.type === SRV && nameKey(r.target) === nameKey(record.name))) continue;
      const key = `${record.type} ${nameKey(record.name)}`;
      if (record.ttl === 0) this.seen.delete(key);
      else this.seen.set(key, { record, until: Date.now() + record.ttl * 1000 });
    }
    for (const { ttl, ...record } of records) {
      if (!ttl) continue;
      if (record.type === PTR && [BEOCORE, BEOCONFIG].some((type) => nameKey(type) === nameKey(record.name))) {
        for (const type of [SRV, TXT]) if (this.runsOut(record.target, type)) missing.push({ name: record.target, type });
      }
      if (record.type === SRV && nameKey(record.name.slice(-3)) === nameKey(BEOCORE) && this.runsOut(record.target, A)) {
        missing.push({ name: record.target, type: A });
      }
    }
    if (missing.length) this.send(missing, []);
  }

  private isTarget(name: Name): boolean {
    return [...this.seen.values()].some(({ record }) => record.type === SRV && nameKey(record.target) === nameKey(name));
  }
}

const serviceKey = (name: string, type: string): string => `${type} ${name}`;

/** @internal The jid in the name of a service. A product that finds its name taken goes on with a number behind it: `jid (2)`. */
export const plainJid = (instance: string): string => instance.replace(/ \(\d+\)$/, '');

/**
 * @internal What to say when a product goes. Not that its address is gone: a product that had a connection with it
 * looks the address up once more, and when that was just withdrawn its overview of the other products, its sessions
 * and its notifications all stand still. The address runs out by itself.
 */
export const farewell = (records: readonly DnsRecord[]): DnsRecord[] => records.filter(({ type }) => type !== A).map((record) => ({ ...record, ttl: 0 }));
