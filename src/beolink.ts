import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { PtpClock, type Clock } from './clock.js';
import { Connection } from './connection.js';
import { MdnsDiscovery, type Discovery } from './discovery.js';
import { FPS_PORT, parseFps } from './fps.js';
import type { Product } from './product.js';
import { Room } from './room.js';

const XMPP_PORT = 5222;
const CONNECT_TIMEOUT = 5000;

export interface BeolinkOptions {
  /** Our IPv4 address on the network of the products. */
  address: string;
  /** How long a room needs to make sound out of audio, as told to the other products. */
  renderDelayMs?: number;
  /** For tests: other ports, another clock, or another way to find products. */
  ports?: { xmpp?: number; audio?: number };
  discovery?: Discovery;
  clock?: Clock;
}

/** Our side of BeoLink on one address. Every room added is a product other products can play to. */
export class Beolink {
  /** The clock of the products, which the audio is timed on. */
  readonly clock: Clock;
  private readonly rooms = new Map<string, Room>();
  private readonly discovery: Discovery;
  private readonly sockets = new Set<Socket>();
  /** Which room the audio from an address and port belongs to. */
  private readonly flows = new Map<string, Room>();
  private servers: Server[] = [];
  private audio: UdpSocket | null = null;
  private xmppPort = 0;

  constructor(private readonly options: BeolinkOptions) {
    this.discovery = options.discovery ?? new MdnsDiscovery(options.address);
    this.clock = options.clock ?? new PtpClock(options.address);
  }

  /** The ports in use, after `start`. */
  get ports(): { xmpp: number; audio: number } {
    return { xmpp: this.xmppPort, audio: this.audio?.address().port ?? 0 };
  }

  async start(): Promise<void> {
    if (this.audio) return;
    try {
      this.xmppPort = await this.listen(this.options.ports?.xmpp ?? XMPP_PORT, (socket) => this.accept(socket));
      const audioPort = await this.listenAudio(this.options.ports?.audio ?? FPS_PORT);
      // A leader keeps this open for as long as it plays and sends a byte every second.
      await this.listen(audioPort, (socket) => socket.resume());
      await this.clock.start();
      await this.discovery.start();
    } catch (error) {
      await this.stop();
      throw error;
    }
    for (const room of this.rooms.values()) this.discovery.announce(room.product, this.xmppPort);
  }

  async stop(): Promise<void> {
    await Promise.all([...this.rooms.values()].map((room) => room.leave()));
    await this.discovery.stop();
    await this.clock.stop();
    for (const socket of this.sockets) socket.destroy();
    await Promise.all(this.servers.map((server) => new Promise((resolve) => server.close(resolve))));
    this.servers = [];
    const { audio } = this;
    this.audio = null;
    if (audio) await new Promise<void>((resolve) => audio.close(() => resolve()));
    this.flows.clear();
  }

  addRoom(product: Product): Room {
    const room = new Room(
      product,
      { connect: (jid, from) => this.connect(jid, from), keeper: () => this.discovery.keeper(), toLocal: (ptp) => this.clock.toLocal(ptp) },
      this.options.renderDelayMs ?? 0,
    );
    if (this.rooms.has(room.jid)) throw new Error(`there is already a room with serial ${product.serial}`);
    this.rooms.set(room.jid, room);
    room.on('end', () => this.forget(room));
    if (this.audio) this.discovery.announce(product, this.xmppPort);
    return room;
  }

  async removeRoom(room: Room): Promise<void> {
    if (!this.rooms.delete(room.jid)) return;
    this.discovery.withdraw(room.product);
    await room.leave();
    this.forget(room);
  }

  private forget(room: Room): void {
    for (const [flow, owner] of this.flows) if (owner === room) this.flows.delete(flow);
  }

  private track(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => this.sockets.delete(socket));
  }

  private listen(port: number, accept: (socket: Socket) => void): Promise<number> {
    const server = createServer((socket) => {
      this.track(socket);
      accept(socket);
    });
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, this.options.address, () => {
        this.servers.push(server);
        resolve((server.address() as { port: number }).port);
      });
    });
  }

  private listenAudio(port: number): Promise<number> {
    const socket = createSocket('udp4');
    socket.on('message', (data, from) => {
      const packet = parseFps(data);
      if (packet) this.roomFor(from.address, from.port)?.receive(packet);
    });
    return new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(port, this.options.address, () => {
        socket.off('error', reject);
        socket.on('error', () => undefined);
        try {
          socket.setRecvBufferSize(1 << 20);
        } catch {
          // The system allows less; the default works too.
        }
        this.audio = socket;
        resolve(socket.address().port);
      });
    });
  }

  // The packets do not say which room they are for. A leader that plays to two rooms is expected to use
  // a port of its own for each, so a new port goes to the room that has waited longest.
  // Not yet seen with real products.
  private roomFor(address: string, port: number): Room | undefined {
    const flow = `${address}:${port}`;
    const known = this.flows.get(flow);
    if (known?.audioFrom === address) return known;
    const listening = [...this.rooms.values()].filter((room) => room.audioFrom === address);
    const taken = new Set(this.flows.values());
    const room = listening.find((candidate) => !taken.has(candidate)) ?? (listening.length === 1 ? listening[0] : undefined);
    if (room) {
      this.forget(room);
      this.flows.set(flow, room);
    }
    return room;
  }

  private accept(socket: Socket): void {
    const connection = new Connection(socket);
    connection.once('open', () => {
      const room = this.rooms.get(connection.local ?? '');
      if (!room) {
        socket.destroy();
        return;
      }
      room.attach(connection);
      connection.start();
    });
  }

  private async connect(jid: string, from: string): Promise<Connection> {
    const place = this.discovery.find(jid);
    if (!place) throw new Error(`${jid} is not on the network`);
    const socket = connect({ host: place.address, port: place.port });
    this.track(socket);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => socket.destroy(new Error(`${jid} does not answer`)), CONNECT_TIMEOUT);
      socket.once('error', reject);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.off('error', reject);
        resolve();
      });
      socket.once('close', () => clearTimeout(timer));
    });
    const connection = new Connection(socket, { local: from, remote: jid });
    const room = this.rooms.get(from);
    room?.attach(connection);
    connection.start();
    return connection;
  }
}
