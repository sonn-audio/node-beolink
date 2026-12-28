import { jidOf, macOf, type Product } from './product.js';
import { escapeXml } from './xml.js';

// The products share one configuration. A leader only plays to a listener it finds there, under
// Devices/<jid>. A product adds itself by sending its entry to the product that announces
// _beoconfig._tcp, and removes itself by sending the same entry again as an Erase.

export interface Registration {
  product: Product;
  /** Every value carries a revision number that counts up for the whole house. */
  revision: number;
  /** How long this product needs to make sound out of audio. */
  renderDelayMs: number;
}

const key = (text: string): string => escapeXml(text.replaceAll('%', '%25').replaceAll('.', '%2E'));

export function registrationRequest(action: 'Insert' | 'Erase', { product, revision, renderDelayMs }: Registration): string {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('the revision is a whole number above zero');
  const stamp = `<item name="_revision"><data>${revision}</data></item>`;
  const value = (name: string, data: string | number) => `<item name="${name}"><data>${escapeXml(String(data))}</data>${stamp}</item>`;
  const group = (name: string, ...items: string[]) => `<item name="${name}">${items.join('')}</item>`;
  const version = group('StreamingVersions#1', value('Ver#1', 1));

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
        group('Fps#1', group('ContentProtection#1', group('Schemes#1', value('Scheme#1', 'NONE'))), version),
        group('Multiroom#1', group('SupportedExperiences#1', value('SupportedExperience#1', 'join'), value('SupportedExperience#1_1', 'expand'))),
      ),
      group('Fps#1', version),
      group('Integrate#1', value('Role#1', 'none'), group('Jid#1', value('^emptyValue', 'true'), stamp)),
    ),
  );
  return `<${action} xmlns="beocore.configuration.1"><config>${entry}</config><version>1</version></${action}>`;
}
