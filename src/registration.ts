import { jidOf, macOf, type Product } from './product.js';
import type { SourceEntry } from './source.js';
import { escapeXml, unescapeXml } from './xml.js';

// The products share one configuration. A leader only plays to a listener it finds there, under
// Devices/<jid>. A product adds itself by sending its entry to the product that announces
// _beoconfig._tcp, and removes itself by sending the same entry again as an Erase.

export interface Registration {
  product: Product;
  /** Every value carries a revision number that counts up for the whole house. */
  revision: number;
  /** How long this product needs to make sound out of audio. */
  renderDelayMs: number;
  /** The labels on audio this product takes. A leader refuses it for the others, and does not offer it as a listener. */
  schemes?: string[];
  /** What others can take from this product. */
  sources?: SourceEntry[];
}

const key = (text: string): string => escapeXml(text.replaceAll('%', '%25').replaceAll('.', '%2E'));

export function registrationRequest(action: 'Insert' | 'Erase', { product, revision, renderDelayMs, schemes = ['NONE'], sources = [] }: Registration): string {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('the revision is a whole number above zero');
  const stamp = `<item name="_revision"><data>${revision}</data></item>`;
  const value = (name: string, data: string | number) => `<item name="${name}"><data>${escapeXml(String(data))}</data>${stamp}</item>`;
  const group = (name: string, ...items: string[]) => `<item name="${name}">${items.join('')}</item>`;
  const empty = (name: string) => group(name, value('^emptyValue', 'true'), stamp);
  const version = group('StreamingVersions#1', value('Ver#1', 1));

  const sourceEntry = ({ key: id, name, type, category, index }: SourceEntry) => [
    value('Category#1', category),
    group('ContentProtection#1', group('Schemes#1', value('Scheme#1', 'NONE'))),
    empty('EmbeddedBinary#1'),
    value('InUse#1', 'true'),
    value('Index#1', index),
    value('Linkable#1', 'true'),
    value('Name#1', name),
    value('ProductName#1', product.name),
    empty('Profile#1'),
    group('SourceType#1', value('Type#1', type)),
    group('UniqueSourceId#1', value('Jid#1', jidOf(product).replaceAll('.', '%2E')), value('Source#1', id)),
  ];

  const entry = group(
    'Devices#1',
    group(
      key(jidOf(product)),
      value('Name#1', product.name),
      group('Macs#1', value('Mac#1', macOf(product))),
      value('ConnectionType#1', 'WIRED'),
      value('RenderDelayMs#1', renderDelayMs),
      group(
        'Render#1',
        group('Fps#1', group('ContentProtection#1', group('Schemes#1', ...schemes.map((scheme, i) => value(i ? `Scheme#1_${i}` : 'Scheme#1', scheme)))), version),
        group('Multiroom#1', group('SupportedExperiences#1', value('SupportedExperience#1', 'join'), value('SupportedExperience#1_1', 'expand'))),
      ),
      group('Fps#1', version),
      group('Integrate#1', value('Role#1', 'none'), empty('Jid#1')),
      ...(sources.length ? [group('Sources#1', ...sources.map((source) => group(key(source.slot), ...sourceEntry(source))))] : []),
    ),
  );
  return `<${action} xmlns="beocore.configuration.1"><config>${entry}</config><version>1</version></${action}>`;
}

/** Asks for everything that changed after revision 0, which is all there is. */
export const CONFIGURATION_REQUEST =
  '<_notification-subscribe xmlns="beocore.configuration.1"><Subscribe><revision>0</revision><version>1</version></Subscribe><_notification-filter></_notification-filter></_notification-subscribe>';

export interface RegisteredProduct {
  name: string;
  renderDelayMs: number;
  revision: number;
  schemes: string[];
  /** In the order the products show them. */
  sources: SourceEntry[];
}

export interface Configuration {
  /** The highest revision in use, also by products that were taken out. */
  revision: number;
  products: Map<string, RegisteredProduct>;
}

/** Reads the answer to `CONFIGURATION_REQUEST`. */
export function parseConfiguration(xml: string): Configuration {
  const configuration: Configuration = { revision: 0, products: new Map() };
  const path: string[] = [];
  let deleted = false;
  let data: string | null = null;
  const use = (revision: number) => {
    if (Number.isSafeInteger(revision)) configuration.revision = Math.max(configuration.revision, revision);
  };
  const store = (value: string) => {
    const name = path.at(-1);
    const jid = path[0] === 'Devices#1' && path.length > 2 ? path[1] : undefined;
    // What was taken out is kept as a name with the revision it went at.
    if (deleted && name !== undefined) return use(Number(value));
    if (name === '_revision') use(Number(value));
    if (!jid) return;
    let product = configuration.products.get(jid);
    if (!product) configuration.products.set(jid, (product = { name: '', renderDelayMs: 0, revision: 0, schemes: [], sources: [] }));
    if (name === '_revision') product.revision = Math.max(product.revision, Number(value) || 0);
    else if (path.length === 3 && name === 'Name#1') product.name = value;
    else if (path.length === 3 && name === 'RenderDelayMs#1') product.renderDelayMs = Number(value) || 0;
    else if (path.slice(2, -1).join('/') === 'Render#1/Fps#1/ContentProtection#1/Schemes#1') product.schemes.push(value);
    else if (path.length > 4 && path[2] === 'Sources#1') {
      const slot = path[3]!;
      let source = product.sources.find((one) => one.slot === slot);
      if (!source) product.sources.push((source = { slot, key: '', name: '', type: '', category: '', index: 0 }));
      const field = path.slice(4).join('/');
      if (field === 'Name#1') source.name = value;
      else if (field === 'Category#1') source.category = value;
      else if (field === 'Index#1') source.index = Number(value) || 0;
      else if (field === 'SourceType#1/Type#1') source.type = value;
      else if (field === 'UniqueSourceId#1/Source#1') source.key = value;
    }
  };
  for (const [, tag, name, text] of xml.matchAll(/<(\/?[\w:.-]+)(?:\s+name="([^"]*)")?[^>]*>([^<]*)/g)) {
    if (tag === 'item') path.push(decodeKey(unescapeXml(name ?? '')));
    else if (tag === '/item') path.pop();
    else if (tag === 'data') data = unescapeXml(text ?? '');
    else if (tag === '/data' && data !== null) {
      store(data);
      data = null;
    } else if (tag === 'deleted') deleted = true;
    else if (tag === '/deleted') deleted = false;
  }
  for (const { sources } of configuration.products.values()) sources.sort((a, b) => a.index - b.index);
  return configuration;
}

const decodeKey = (key: string): string => key.replace(/%([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
