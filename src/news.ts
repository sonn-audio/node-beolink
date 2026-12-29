// What a product tells on its web interface (`/BeoNotify/Notifications`), one JSON object on a line. The names and
// the depth of the fields differ between products and between their versions, so they are looked for by name.

export type PlayState = 'play' | 'pause' | 'stop';

export interface ProductSource {
  /** Such as `B&O Radio`. */
  name?: string;
  /** Such as `beoradio:3051…`: the source and the product it belongs to. Empty when nothing plays. */
  id: string;
  /** The product the source belongs to: another one when the product listens along. */
  jid?: string;
  /** Such as `BEO RADIO`, `HDMI` or `LINE IN`. */
  type?: string;
  /** Such as `MUSIC` or `RADIO`. */
  category?: string;
  /** Whether other rooms may listen along: the product offers it to them, and its sound is not protected. */
  shareable?: boolean;
  /** Whether other products may play along with it. */
  linkable?: boolean;
  /** The name of the product it belongs to. */
  product?: string;
}

export type ProductNews =
  | { type: 'source'; source: ProductSource; state?: PlayState; listeners?: string[] }
  /** Who play along, the product itself among them, when that changes. */
  | { type: 'listeners'; listeners: string[] }
  | { type: 'track'; title?: string; artist?: string; album?: string; image?: string; duration?: number; source?: string; station?: string; item?: string }
  | { type: 'station'; name?: string; text?: string; image?: string; item?: string }
  | { type: 'progress'; state?: PlayState; position?: number; duration?: number; item?: string }
  | { type: 'ended' }
  | { type: 'volume'; level: number; muted: boolean; maximum?: number };

type News<T extends ProductNews['type']> = Extract<ProductNews, { type: T }>;

/** Reads one notification. Null for one that says nothing about what plays or how loud. `origin` completes the address of a picture. */
export function readNews(message: unknown, origin: string): ProductNews | null {
  const root = asRecord(message);
  if (!root) return null;
  const notification = asRecord(root.notification);
  const data = asRecord(notification?.data ?? root.data ?? root) ?? {};
  const text = (...keys: string[]) => findStringValue(data, keys) ?? undefined;
  const count = (...keys: string[]) => {
    const value = findNumberValue(data, keys);
    return value !== null && value >= 0 ? value : undefined;
  };
  const item = text('playQueueItemId');
  const listener = asRecord(data.primaryExperience)?.listener;
  const listeners = Array.isArray(listener) ? listener.filter((jid) => typeof jid === 'string') : undefined;
  switch (pickString(notification?.type) ?? pickString(root.type)) {
    case 'SOURCE': {
      const source = asRecord(asRecord(data.primaryExperience)?.source);
      const primary = text('primary');
      const jid = pickString(data.primaryJid);
      const read = source ? readSource(source) : null;
      const name = pickString(source?.friendlyName) ?? pickString(source?.name) ?? pickString(source?.id) ?? findNestedSourceName(data) ?? primary;
      return drop<News<'source'>>({
        type: 'source',
        source: drop<ProductSource>({ ...read, name: name ?? undefined, id: primary ?? read?.id ?? '', jid: jid ?? read?.jid }),
        state: playState(text('state')),
        listeners,
      });
    }
    case 'SOURCE_EXPERIENCE_CHANGED':
      return listeners ? { type: 'listeners', listeners } : null;
    case 'NOW_PLAYING_STORED_MUSIC':
      return drop<News<'track'>>({
        type: 'track',
        title: text('name', 'title', 'tracktitle'),
        artist: text('artist', 'artistname'),
        album: text('album', 'albumname'),
        source: text('source', 'sourceName'),
        station: text('station', 'stationname'),
        image: findCoverUrl(data, origin) ?? undefined,
        duration: count('duration', 'totalDuration'),
        item,
      });
    case 'NOW_PLAYING_NET_RADIO':
      return drop<News<'station'>>({ type: 'station', name: text('name'), text: text('liveDescription'), image: findCoverUrl(data, origin) ?? undefined, item });
    case 'PROGRESS_INFORMATION':
      return drop<News<'progress'>>({
        type: 'progress',
        state: playState(text('state')),
        position: count('position', 'elapsed', 'time', 'progress'),
        duration: count('totalDuration', 'duration', 'length'),
        item,
      });
    case 'NOW_PLAYING_ENDED':
      return { type: 'ended' };
    case 'VOLUME': {
      const speaker = asRecord(data.speaker);
      const level = speaker && findNumberValue({ level: speaker.level }, ['level']);
      if (typeof level !== 'number' || level < 0) return null;
      const maximum = findNumberValue(asRecord(speaker?.range), ['maximum', 'max']);
      return drop<News<'volume'>>({ type: 'volume', level, muted: speaker?.muted === true, maximum: maximum && maximum > 0 ? maximum : undefined });
    }
    default:
      return null;
  }
}

function readSource(source: Record<string, unknown>): ProductSource {
  const product = asRecord(source.product);
  const type = pickString(asRecord(source.sourceType)?.type) ?? undefined;
  const schemes = asRecord(source.contentProtection)?.schemeList;
  // A line input is the one thing with a label that a room takes; see `LINE_IN` in room.ts.
  const open = type === 'LINE IN' ? ['NONE', 'PROPRIETARY'] : ['NONE'];
  const shareable = source.linkable === true && Array.isArray(schemes) && schemes.length > 0 && schemes.every((scheme) => open.includes(scheme));
  return drop<ProductSource>({
    name: pickString(source.friendlyName) ?? pickString(source.name) ?? undefined,
    id: pickString(source.id) ?? '',
    jid: pickString(product?.jid) ?? undefined,
    type,
    category: pickString(source.category) ?? undefined,
    product: pickString(product?.friendlyName) ?? undefined,
    shareable: shareable || undefined,
    linkable: source.linkable === true || undefined,
  });
}

/** The sources a product has itself and that are in use, without those it borrows, in its own order. */
export function readSources(answer: unknown): ProductSource[] {
  const list = asRecord(answer)?.sources;
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => asRecord(Array.isArray(entry) ? entry[1] : entry))
    .filter((source) => source !== null && source !== undefined && source.borrowed !== true && source.inUse !== false)
    .map((source) => readSource(source!))
    .filter(({ id }) => id !== '');
}

/** Without the fields that are not there. */
function drop<T extends object>(value: { [K in keyof T]: T[K] | undefined }): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}

function playState(token = ''): PlayState | undefined {
  const state = token.toUpperCase();
  if (state.includes('PAUSE')) return 'pause';
  if (/STOP|IDLE|STANDBY|^OFF$/.test(state)) return 'stop';
  if (/PLAY|START|BUFFERING/.test(state)) return 'play';
  return undefined;
}

function findCoverUrl(payload: unknown, baseOrigin: string | null): string | null {
  const trackImage = pickImageUrlFromArray(findArrayByKey(payload, ['trackimage']));
  const normalizedTrackImage = normalizeCoverUrl(trackImage, baseOrigin);
  if (normalizedTrackImage) {
    return normalizedTrackImage;
  }

  const albumImage = pickImageUrlFromArray(findArrayByKey(payload, ['albumimage']));
  const normalizedAlbumImage = normalizeCoverUrl(albumImage, baseOrigin);
  if (normalizedAlbumImage) {
    return normalizedAlbumImage;
  }

  const artistImage = pickImageUrlFromArray(findArrayByKey(payload, ['artistimage']));
  const normalizedArtistImage = normalizeCoverUrl(artistImage, baseOrigin);
  if (normalizedArtistImage) {
    return normalizedArtistImage;
  }

  const direct = findStringValue(payload, [
    'coverurl',
    'cover',
    'imageurl',
    'arturl',
    'albumarturl',
    'thumbnailurl',
    'pictureurl',
  ]);
  const normalizedDirect = normalizeCoverUrl(direct, baseOrigin);
  if (normalizedDirect) {
    return normalizedDirect;
  }

  const fromArtworkObject = findStringFromKnownObject(payload, [
    'cover',
    'image',
    'art',
    'artwork',
    'albumart',
    'thumbnail',
    'picture',
  ]);
  const normalizedKnown = normalizeCoverUrl(fromArtworkObject, baseOrigin);
  if (normalizedKnown) {
    return normalizedKnown;
  }

  const discovered = discoverCandidateImageUrls(payload);
  for (const candidate of discovered) {
    const normalized = normalizeCoverUrl(candidate, baseOrigin);
    if (normalized) {
      return normalized;
    }
  }

  return null;
}

function findNestedSourceName(value: unknown): string | null {
  const sourceRecord = findRecordByKey(value, ['source']);
  if (!sourceRecord) return null;
  return (
    pickString(sourceRecord.name) ??
    pickString(sourceRecord.friendlyName) ??
    pickString(sourceRecord.label) ??
    pickString(sourceRecord.id)
  );
}

function findStringFromKnownObject(value: unknown, keys: string[]): string | null {
  const record = findRecordByKey(value, keys);
  if (!record) return null;
  return (
    pickString(record.url) ??
    pickString(record.uri) ??
    pickString(record.src) ??
    pickString(record.path) ??
    pickString(record.href)
  );
}

function findArrayByKey(value: unknown, keys: string[], depth = 0): unknown[] | null {
  if (depth > 6 || value == null) return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findArrayByKey(entry, keys, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const record = asRecord(value);
  if (!record) return null;
  const keySet = new Set(keys.map((key) => key.toLowerCase()));
  for (const [key, child] of Object.entries(record)) {
    if (keySet.has(key.toLowerCase()) && Array.isArray(child)) {
      return child;
    }
    const found = findArrayByKey(child, keys, depth + 1);
    if (found) return found;
  }
  return null;
}

function pickImageUrlFromArray(items: unknown[] | null): string | null {
  if (!items || items.length === 0) return null;
  for (const item of items) {
    const record = asRecord(item);
    if (!record) continue;
    const candidate =
      pickString(record.url) ??
      pickString(record.uri) ??
      pickString(record.src) ??
      pickString(record.href);
    if (candidate) return candidate;
  }
  return null;
}

function discoverCandidateImageUrls(value: unknown, depth = 0, keyHint = ''): string[] {
  if (depth > 6 || value == null) return [];
  if (typeof value === 'string') {
    if (isLikelyImageReference(value, keyHint)) {
      return [value];
    }
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => discoverCandidateImageUrls(entry, depth + 1, keyHint));
  }
  const record = asRecord(value);
  if (!record) return [];
  const candidates: string[] = [];
  for (const [key, child] of Object.entries(record)) {
    const nextHint = `${keyHint}.${key}`.toLowerCase();
    candidates.push(...discoverCandidateImageUrls(child, depth + 1, nextHint));
  }
  return candidates;
}

function isLikelyImageReference(raw: string, keyHint: string): boolean {
  const value = raw.trim().toLowerCase();
  if (!value) return false;
  if (value.startsWith('data:image/')) return true;
  if (/\.(jpg|jpeg|png|webp|gif|bmp|avif)(\?|$)/i.test(value)) return true;
  if (/(cover|albumart|artwork|thumbnail|image|picture|icon)/i.test(keyHint)) return true;
  if (/(cover|albumart|artwork|thumbnail|image|picture|icon)/i.test(value)) return true;
  return false;
}

function normalizeCoverUrl(raw: string | null, baseOrigin: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^data:image\//i.test(trimmed)) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('//')) return `http:${trimmed}`;
  if (trimmed.startsWith('/')) {
    return baseOrigin ? `${baseOrigin}${trimmed}` : null;
  }
  return null;
}

function findRecordByKey(
  value: unknown,
  keys: string[],
  depth = 0,
): Record<string, unknown> | null {
  if (depth > 5 || value == null) return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findRecordByKey(entry, keys, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const record = asRecord(value);
  if (!record) return null;
  const keySet = new Set(keys.map((key) => key.toLowerCase()));
  for (const [key, child] of Object.entries(record)) {
    if (keySet.has(key.toLowerCase())) {
      const candidate = asRecord(child);
      if (candidate) return candidate;
    }
    const nested = findRecordByKey(child, keys, depth + 1);
    if (nested) return nested;
  }
  return null;
}

function findStringValue(value: unknown, keys: string[], depth = 0): string | null {
  if (depth > 5 || value == null) return null;
  if (typeof value === 'string') return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findStringValue(entry, keys, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const record = asRecord(value);
  if (!record) return null;
  const keySet = new Set(keys.map((key) => key.toLowerCase()));
  for (const [key, child] of Object.entries(record)) {
    if (keySet.has(key.toLowerCase())) {
      const candidate = pickString(child);
      if (candidate) return candidate;
    }
    const nested = findStringValue(child, keys, depth + 1);
    if (nested) return nested;
  }
  return null;
}

function findNumberValue(value: unknown, keys: string[], depth = 0): number | null {
  if (depth > 5 || value == null) return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findNumberValue(entry, keys, depth + 1);
      if (typeof found === 'number') return found;
    }
    return null;
  }
  const record = asRecord(value);
  if (!record) return null;
  const keySet = new Set(keys.map((key) => key.toLowerCase()));
  for (const [key, child] of Object.entries(record)) {
    if (keySet.has(key.toLowerCase())) {
      if (typeof child === 'number' && Number.isFinite(child)) return child;
      if (typeof child === 'string' && child.trim()) {
        const parsed = Number(child);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
    const nested = findNumberValue(child, keys, depth + 1);
    if (typeof nested === 'number') return nested;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function pickString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}
