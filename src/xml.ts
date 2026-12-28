// Just enough XML for BeoLink stanzas: they are small, flat and always from a product.

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const CHARACTERS: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export const escapeXml = (text: string): string => text.replace(/[&<>"']/g, (c) => ENTITIES[c]!);

export const unescapeXml = (text: string): string =>
  text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (all, dec, hex, name) => {
    if (name) return CHARACTERS[name] ?? all;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

export function attribute(tag: string, name: string): string | undefined {
  const found = new RegExp(`\\s${name}=(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return found ? unescapeXml(found[1] ?? found[2] ?? '') : undefined;
}

/** The text of the first element with this name. */
export function textOf(xml: string, name: string): string | undefined {
  const found = new RegExp(`<${name}(?:\\s[^>]*)?>([^<]*)</${name}>`).exec(xml);
  return found ? unescapeXml(found[1]!) : undefined;
}

export interface Stanza {
  name: string;
  /** The opening tag. */
  head: string;
  /** What is between the opening and the closing tag. */
  body: string;
}

const LIMIT = 4_000_000;

/** Cuts a stream of text into stanzas. The stream's own opening tag never closes, so it is one by itself. */
export class StanzaReader {
  private buffer = '';

  push(text: string): Stanza[] {
    this.buffer += text;
    const stanzas: Stanza[] = [];
    for (;;) {
      this.buffer = this.buffer.trimStart();
      const open = /^<(\?xml|\/?[\w:.-]+)(?:"[^"]*"|'[^']*'|[^>"'])*>/.exec(this.buffer);
      if (!open) {
        if (this.buffer && this.buffer[0] !== '<') throw new Error('not a BeoLink stream');
        break;
      }
      const [head, name] = open as unknown as [string, string];
      let end = head.length;
      let body = '';
      const alone = name === '?xml' || name.startsWith('/') || name === 'stream:stream' || head.endsWith('/>');
      if (!alone) {
        const close = this.buffer.indexOf(`</${name}>`, end);
        if (close < 0) break;
        body = this.buffer.slice(end, close);
        end = close + name.length + 3;
      }
      this.buffer = this.buffer.slice(end);
      if (name !== '?xml') stanzas.push({ name, head, body });
    }
    if (this.buffer.length > LIMIT) throw new Error('stanza too large');
    return stanzas;
  }
}
