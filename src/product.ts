export const DOMAIN = 'products.bang-olufsen.com';

/** Who we are on the BeoLink network. Every room is a product of its own. */
export interface Product {
  /** The name other products and the app show. */
  name: string;
  /** Eight digits, made up and stable. Never the serial number of a real product. */
  serial: string;
  /** Type and item number. The default is a BeoLink Converter NL/ML. */
  type?: string;
  item?: string;
}

export function jidOf({ type = '1790', item = '1179011', serial }: Product): string {
  if (!/^\d{8}$/.test(serial)) throw new Error(`a serial number has eight digits, not "${serial}"`);
  return `${type}.${item}.${serial}@${DOMAIN}`;
}

export function hostOf({ serial }: Product): string {
  return `BLC-${serial}.local`;
}

/** A locally administered address, so it is no one else's. */
export function macOf({ serial }: Product): string {
  return `02:00:${serial.match(/../g)!.join(':')}`;
}
