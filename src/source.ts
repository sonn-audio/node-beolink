/** `linein` is an input, `radio` has stations, `music` has tracks. */
export type SourceKind = 'linein' | 'radio' | 'music';

/** Something a room offers, which the other products can choose. */
export interface Source {
  /** Letters, digits and dashes. Keep it: a product remembers the source by it. */
  id: string;
  /** What the products and the B&O app show. */
  name: string;
  kind: SourceKind;
}

/** @internal A source as the shared configuration has it. */
export interface SourceEntry {
  /** Its place among the sources of the product. */
  slot: string;
  /** What a product asks for. */
  key: string;
  name: string;
  type: string;
  category: string;
  index: number;
}

export function entryOf({ id, name, kind }: Source, index = 1): SourceEntry {
  if (!/^[a-z\d-]+$/i.test(id)) throw new Error(`the id of a source has letters, digits and dashes, not "${id}"`);
  switch (kind) {
    case 'linein':
      // The B&O app says LIVE for an A.AUX, by its own name. A LINE IN is called Line-In there, and gets a progress bar.
      return { slot: `linein-${id}`, key: `linein-${id}`, name, type: 'A.AUX', category: 'MUSIC', index };
    case 'radio':
      return { slot: 'RADIO', key: 'beoradio', name, type: 'BEO RADIO', category: 'RADIO', index };
    case 'music':
      return { slot: 'TP1', key: 'music', name, type: 'MUSIC', category: 'MUSIC', index };
  }
}

/** The products know radio and music by a fixed name, so a room has one of each at most. */
export function entriesOf(sources: Source[]): SourceEntry[] {
  const entries = sources.map((source, i) => entryOf(source, i + 1));
  const twice = entries.find(({ key }, i) => entries.findIndex((other) => other.key === key) !== i);
  if (twice) throw new Error(`a room can offer ${twice.key} once`);
  return entries;
}
