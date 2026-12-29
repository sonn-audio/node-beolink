import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { PtpClock, type Clock } from './clock.js';
import { Connection } from './connection.js';
import { MdnsDiscovery, type Discovery } from './discovery.js';
import { controlSequence, FPS_PORT, parseAgain, parseFps, writeAgain } from './fps.js';
import type { Product } from './product.js';
import { Room, type RoomOptions } from './room.js';

const XMPP_PORT = 5222;
/** Where the products have their web interface. */
const WEB_PORT = 8080;
const CONNECT_TIMEOUT = 5000;

export interface BeolinkOptions {
  /** Our IPv4 address on the network of the products. */
  address: string;
  /** How long a room needs to make sound out of audio, as told to the other products. */
  renderDelayMs?: number;
  /** For tests: other ports, another clock, or another way to find products. */
  ports?: { xmpp?: number; audio?: number; peerAudio?: number; peerWeb?: number };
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
  /** What the products opened to our rooms. */
  private readonly theirs = new Set<Connection>();
  private readonly connections = new Set<Connection>();
  private servers: Server[] = [];
  private audio: UdpSocket | null = null;
  /** Where the products ask for audio they missed. */
  private missed: UdpSocket | null = null;
  private xmppPort = 0;
  private stopping = false;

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
      await this.listenMissed(audioPort + 1);
      await this.clock.start();
      await this.discovery.start();
    } catch (error) {
      await this.stop();
      throw error;
    }
    for (const room of this.rooms.values()) this.discovery.announce(room.product, this.xmppPort);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await Promise.all([...this.rooms.values()].map((room) => room.close()));
    await this.discovery.stop();
    await this.clock.stop();
    for (const socket of this.sockets) socket.destroy();
    await Promise.all(this.servers.map((server) => new Promise((resolve) => server.close(resolve))));
    this.servers = [];
    const sockets = [this.audio, this.missed];
    this.audio = this.missed = null;
    await Promise.all(sockets.map((socket) => socket && new Promise<void>((resolve) => socket.close(() => resolve()))));
    this.stopping = false;
  }

  /** Where a product is now, or undefined when it is not on the network. */
  addressOf(jid: string): string | undefined {
    return this.discovery.find(jid)?.address;
  }

  /** The jids of the other products on the network. */
  products(): string[] {
    return this.discovery.products();
  }

  addRoom(product: Product, options: RoomOptions = {}): Room {
    const audioPort = this.options.ports?.peerAudio ?? FPS_PORT;
    const room = new Room(
      product,
      { connect: (jid, from) => this.connect(jid, from), keeper: () => this.discovery.keeper(), products: () => this.discovery.products(), isOurs: (jid) => this.rooms.has(jid), again: (address, sequences) => this.audio?.send(writeAgain(sequences), audioPort + 1, address, () => undefined), clock: this.clock, audioPort, webPort: this.options.ports?.peerWeb ?? WEB_PORT },
      this.options.renderDelayMs ?? 0,
      options,
    );
    if (this.rooms.has(room.jid)) throw new Error(`there is already a room with serial ${product.serial}`);
    this.rooms.set(room.jid, room);
    // The leader stops its stream to our address when one room leaves. The rooms that stay ask again at once:
    // the audio is two seconds early, so nothing is heard of it.
    let address: string | null = null;
    room.on('session', (session) => (address = session.address));
    room.on('end', () => {
      if (this.stopping) return;
      for (const other of this.rooms.values()) if (other !== room && other.audioFrom === address) void other.renew();
    });
    if (this.audio) this.discovery.announce(product, this.xmppPort);
    return room;
  }

  async removeRoom(room: Room): Promise<void> {
    if (!this.rooms.delete(room.jid)) return;
    await room.close();
    this.discovery.withdraw(room.product);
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
      const sequence = packet?.sequence ?? controlSequence(data);
      if (sequence === null) return;
      // A leader plays one thing at a time, and sends it to an address, not to a room: it is for every room
      // that listens to this leader. Should it come once for each, the rooms drop what they already have.
      for (const room of this.rooms.values()) if (room.audioFrom === from.address) room.receive(sequence, packet);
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

  /** Without this port the audio goes out all the same; what gets lost on the way then stays lost. */
  private listenMissed(port: number): Promise<void> {
    const socket = createSocket('udp4');
    socket.on('message', (data, from) => {
      const sequences = parseAgain(data);
      if (sequences) for (const room of this.rooms.values()) room.again(from.address, sequences);
    });
    return new Promise((resolve) => {
      socket.on('error', () => {
        if (this.missed !== socket) socket.close();
        resolve();
      });
      socket.bind(port, this.options.address, () => {
        this.missed = socket;
        resolve();
      });
    });
  }

  private accept(socket: Socket): void {
    const connection = new Connection(socket);
    connection.once('open', () => {
      const room = this.rooms.get(connection.local ?? '');
      if (!room) {
        socket.destroy();
        return;
      }
      this.follow(connection);
      this.theirs.add(connection);
      connection.once('close', () => this.theirs.delete(connection));
      room.attach(connection);
      connection.start();
    });
  }

  /**
   * When we and a product open a connection to each other at the same time, both stay. The product then answers
   * on one of them, whichever we asked on.
   */
  private follow(connection: Connection): void {
    this.connections.add(connection);
    connection.once('close', () => this.connections.delete(connection));
    connection.on('stray', (answer) => {
      for (const other of this.connections) if (other.local === connection.local && other.remote === connection.remote && other.settle(answer)) return;
    });
  }

  private async connect(jid: string, from: string): Promise<Connection> {
    // A product keeps one connection to another, and answers there whatever we ask it on a second one. It comes
    // back by itself when it sees a room again that it played to before.
    for (const connection of this.theirs) if (connection.local === from && connection.remote === jid) return connection;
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
    this.follow(connection);
    const room = this.rooms.get(from);
    room?.attach(connection);
    connection.start();
    return connection;
  }
}
