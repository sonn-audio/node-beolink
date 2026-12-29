import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { attribute, escapeXml, StanzaReader, textOf, type Stanza } from './xml.js';

const ANSWER_TIMEOUT = 8000;
/** One count for all connections: an answer can come in on another one than its question went out on. */
let counter = 0;

export interface IncomingRequest {
  id: string;
  type: string;
  /** The element inside the iq, such as `ConnectRequest`. */
  element: string;
  body: string;
}

/** @internal */
export interface Answer {
  id: string;
  type: 'result' | 'error';
  body: string;
}

interface ConnectionEvents {
  open: [];
  request: [IncomingRequest];
  notification: [string];
  /** An answer to a question that was not asked here. */
  stray: [Answer];
  close: [];
}

/** One XMPP stream with another product. Either side may open it, and both use it to ask and to answer. */
export class Connection extends EventEmitter<ConnectionEvents> {
  /** Our own jid. On a stream the other side opened, the jid it asked for. */
  local: string | undefined;
  remote: string | undefined;
  /** Whether the other product opened it. */
  readonly theirs: boolean;
  readonly address: string;
  private readonly reader = new StanzaReader();
  private readonly decoder = new StringDecoder('utf8');
  private readonly waiting = new Map<string, { resolve: (body: string) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private sentOpening = false;
  /** Whether it is known which room this is for. */
  private met = false;

  constructor(
    private readonly socket: Socket,
    ends: { local?: string; remote?: string } = {},
  ) {
    super();
    this.local = ends.local;
    this.remote = ends.remote;
    this.theirs = !ends.remote;
    this.address = (socket.remoteAddress ?? '').replace('::ffff:', '');
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 20_000);
    socket.on('data', (data) => this.receive(this.decoder.write(data)));
    socket.on('error', () => undefined); // 'close' follows
    socket.on('close', () => {
      for (const { reject, timer } of this.waiting.values()) {
        clearTimeout(timer);
        reject(new Error('the other product closed the connection'));
      }
      this.waiting.clear();
      this.emit('close');
    });
  }

  start(): void {
    if (this.sentOpening) return;
    this.sentOpening = true;
    // The products write the attributes in this order and send no XML declaration.
    this.socket.write(
      `<stream:stream xmlns="jabber:client" version="1.0" xmlns:stream="http://etherx.jabber.org/streams" from="${escapeXml(this.local ?? '')}" to="${escapeXml(this.remote ?? '')}">`,
    );
  }

  /** Asks the other product something. Resolves with the content of its answer. */
  request(type: 'get' | 'set', content: string): Promise<string> {
    const id = String(++counter);
    return new Promise((resolve, reject) => {
      if (!this.socket.writable) {
        reject(new Error('the connection is closed'));
        return;
      }
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error('the other product did not answer'));
      }, ANSWER_TIMEOUT);
      this.waiting.set(id, { resolve, reject, timer });
      this.iq(id, type, content);
    });
  }

  reply(id: string, content: string): void {
    this.iq(id, 'result', content);
  }

  refuse(id: string): void {
    this.iq(id, 'error', '<error type="cancel"><feature-not-implemented xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error>');
  }

  /** Tells the other product something it subscribed to. */
  notify(content: string): void {
    if (!this.socket.writable) return;
    this.socket.write(`<message to="${escapeXml(this.remote ?? '')}" from="${escapeXml(this.local ?? '')}"><body>${content}</body></message>`);
  }

  /** Ends it when we opened it. One the other product opened is its to end. */
  done(): void {
    if (!this.theirs) this.end();
  }

  end(): void {
    if (this.socket.writable) this.socket.end(this.sentOpening ? '</stream:stream>' : '');
    setTimeout(() => this.socket.destroy(), 500).unref();
  }

  /** @internal Takes an answer to a question asked here. False when it was not. */
  settle({ id, type, body }: Answer): boolean {
    const waiting = this.waiting.get(id);
    if (!waiting) return false;
    this.waiting.delete(id);
    clearTimeout(waiting.timer);
    if (type === 'result') waiting.resolve(body);
    else waiting.reject(new Error(textOf(body, 'text') ?? 'the other product refused'));
    return true;
  }

  private iq(id: string, type: string, content: string): void {
    if (!this.socket.writable) return;
    this.socket.write(
      `<iq id="${escapeXml(id)}" to="${escapeXml(this.remote ?? '')}" from="${escapeXml(this.local ?? '')}" type="${type}">${content}</iq>`,
    );
  }

  private receive(text: string): void {
    let stanzas: Stanza[];
    try {
      stanzas = this.reader.push(text);
    } catch {
      this.socket.destroy();
      return;
    }
    for (const stanza of stanzas) this.handle(stanza);
  }

  /**
   * The products open a stream to the jid they want. Others open it to the domain, as XMPP has it, and only
   * their first question says which of the rooms at this address it is for.
   */
  private meet(head: string): void {
    if (this.met) return;
    const to = attribute(head, 'to');
    this.local ??= to?.includes('@') ? to : undefined;
    if (!this.local) return;
    this.met = true;
    this.emit('open');
  }

  private handle({ name, head, body }: Stanza): void {
    switch (name) {
      case 'stream:stream':
        this.remote ??= attribute(head, 'from');
        this.meet(head);
        return;
      case '/stream:stream':
        this.end();
        return;
      case 'message':
        this.meet(head);
        this.emit('notification', body);
        return;
      case 'iq': {
        this.meet(head);
        const id = attribute(head, 'id') ?? '';
        const type = attribute(head, 'type') ?? '';
        if (type === 'result' || type === 'error') {
          const answer: Answer = { id, type, body };
          if (!this.settle(answer)) this.emit('stray', answer);
          return;
        }
        const element = /^\s*<([\w:.-]+)/.exec(body)?.[1] ?? '';
        this.emit('request', { id, type, element, body });
      }
    }
  }
}
