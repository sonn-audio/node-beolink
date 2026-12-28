// DNS messages for mDNS. Names are kept as lists of labels, because the name of a BeoLink product
// is one label with dots in it: "1790.1179011.12345678@products.bang-olufsen.com".

export type Name = readonly string[];

export const A = 1;
export const PTR = 12;
export const TXT = 16;
export const SRV = 33;
export const ANY = 255;

export interface Question {
  name: Name;
  type: number;
}

export type DnsRecord = { name: Name; ttl: number } & (
  | { type: typeof A; address: string }
  | { type: typeof PTR; target: Name }
  | { type: typeof TXT; text: Record<string, string> }
  | { type: typeof SRV; port: number; target: Name }
);

export interface Message {
  id: number;
  response: boolean;
  questions: Question[];
  records: DnsRecord[];
}

/** Names compare without regard to case. */
export const nameKey = (name: Name): string => JSON.stringify(name).toLowerCase();

const u16 = (...values: number[]): Buffer => {
  const out = Buffer.alloc(values.length * 2);
  values.forEach((value, i) => out.writeUInt16BE(value, i * 2));
  return out;
};

function encodeName(name: Name): Buffer {
  const parts = name.map((label) => {
    const text = Buffer.from(label);
    if (text.length < 1 || text.length > 63) throw new Error(`"${label}" does not fit in a DNS label`);
    return Buffer.concat([Buffer.from([text.length]), text]);
  });
  return Buffer.concat([...parts, Buffer.from([0])]);
}

function encodeData(record: DnsRecord): Buffer {
  switch (record.type) {
    case A:
      return Buffer.from(record.address.split('.').map(Number));
    case PTR:
      return encodeName(record.target);
    case SRV:
      return Buffer.concat([u16(0, 0, record.port), encodeName(record.target)]);
    case TXT: {
      const entries = Object.entries(record.text).map(([key, value]) => {
        const text = Buffer.from(`${key}=${value}`);
        if (text.length > 255) throw new Error(`the TXT value of ${key} is too long`);
        return Buffer.concat([Buffer.from([text.length]), text]);
      });
      return entries.length ? Buffer.concat(entries) : Buffer.from([0]);
    }
  }
}

export function encode({ id, response, questions, records }: Message): Buffer {
  const parts = [u16(id, response ? 0x8400 : 0, questions.length, records.length, 0, 0)];
  for (const { name, type } of questions) parts.push(encodeName(name), u16(type, 1));
  for (const record of records) {
    // PTR records are shared by all products, the others are ours alone: those replace what was cached.
    const data = encodeData(record);
    parts.push(encodeName(record.name), u16(record.type, record.type === PTR ? 1 : 0x8001, record.ttl >>> 16, record.ttl & 0xffff, data.length), data);
  }
  return Buffer.concat(parts);
}

/** Null when it is not a message we can read. */
export function decode(data: Buffer): Message | null {
  try {
    let at = 12;
    const readName = (): Name => {
      const labels: string[] = [];
      let from = at;
      let end = -1;
      for (let jumps = 0; ; ) {
        const length = data.readUInt8(from);
        if (length === 0) {
          at = end < 0 ? from + 1 : end;
          return labels;
        }
        if (length >= 0xc0) {
          if (++jumps > 32) throw new Error('name goes in circles');
          if (end < 0) end = from + 2;
          from = data.readUInt16BE(from) & 0x3fff;
          continue;
        }
        if (from + 1 + length > data.length) throw new Error('name runs over the end');
        labels.push(data.toString('utf8', from + 1, from + 1 + length));
        from += 1 + length;
      }
    };
    const message: Message = { id: data.readUInt16BE(0), response: (data.readUInt16BE(2) & 0x8000) !== 0, questions: [], records: [] };
    for (let i = data.readUInt16BE(4); i > 0; i--) {
      const name = readName();
      message.questions.push({ name, type: data.readUInt16BE(at) });
      at += 4;
    }
    for (let i = data.readUInt16BE(6) + data.readUInt16BE(8) + data.readUInt16BE(10); i > 0; i--) {
      const name = readName();
      const type = data.readUInt16BE(at);
      const ttl = data.readUInt32BE(at + 4);
      const start = at + 10;
      const next = start + data.readUInt16BE(at + 8);
      if (next > data.length) throw new Error('record runs over the end');
      at = start;
      if (type === A && next - start === 4) message.records.push({ name, ttl, type, address: [...data.subarray(start, next)].join('.') });
      else if (type === PTR) message.records.push({ name, ttl, type, target: readName() });
      else if (type === SRV) {
        const port = data.readUInt16BE(start + 4);
        at = start + 6;
        message.records.push({ name, ttl, type, port, target: readName() });
      } else if (type === TXT) {
        const text: Record<string, string> = {};
        for (let from = start; from < next; ) {
          const length = data.readUInt8(from);
          const entry = data.toString('utf8', from + 1, Math.min(from + 1 + length, next));
          const split = entry.indexOf('=');
          if (split > 0) text[entry.slice(0, split)] = entry.slice(split + 1);
          from += 1 + length;
        }
        message.records.push({ name, ttl, type, text });
      }
      at = next;
    }
    return message;
  } catch {
    return null;
  }
}
