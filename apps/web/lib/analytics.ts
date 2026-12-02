/**
 * Vercel Web Analytics helpers.
 *
 * Page views are sent only on the production deployment. Custom events stay
 * behind NEXT_PUBLIC_ANALYTICS_EVENTS (default off) because they need a paid
 * Vercel plan; the wrapper still validates a fixed allow-list so nothing
 * free-text or visitor-identifying can leak through if the flag is later
 * turned on.
 */
import { track as vercelTrack } from '@vercel/analytics';
import type { BeforeSend, BeforeSendEvent } from '@vercel/analytics/next';

export const ANALYTICS_EVENTS = [
  'search',
  'train_card_open',
  'share_create',
  'share_view',
  'share_expired_view',
  'map_interact',
  'map_unsupported',
  'follow_train',
] as const;

export type AnalyticsEventName = (typeof ANALYTICS_EVENTS)[number];

export const SEARCH_KINDS = ['station', 'train', 'journey', 'mixed', 'none'] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

export const CARD_SOURCES = ['map', 'search', 'list', 'departures', 'guide'] as const;
export type CardSource = (typeof CARD_SOURCES)[number];

export const ZOOM_BANDS = ['z0-8', 'z9-11', 'z12-14', 'z15+'] as const;
export type ZoomBand = (typeof ZOOM_BANDS)[number];

export const ANALYTICS_NOTICE = 'Anonymous, cookie-free usage stats via Vercel Web Analytics.';

const EVENT_SET = new Set<string>(ANALYTICS_EVENTS);
const SEARCH_KIND_SET = new Set<string>(SEARCH_KINDS);
const CARD_SOURCE_SET = new Set<string>(CARD_SOURCES);
const ZOOM_BAND_SET = new Set<string>(ZOOM_BANDS);
const RESULTS_MAX = 9999;

export type AnalyticsProps = Record<string, string | number | boolean>;
export type SanitizedEvent = { name: AnalyticsEventName; data?: AnalyticsProps };
export type AnalyticsSender = (name: AnalyticsEventName, data?: AnalyticsProps) => void;

let sender: AnalyticsSender | undefined;
let mapInteracted = false;
let mapUnsupportedSent = false;

/** Test hook: swap the outgoing sender, and reset once-per-visit flags. */
export function configureAnalytics(opts: { sender?: AnalyticsSender; reset?: boolean } = {}): void {
  if (opts.reset) {
    mapInteracted = false;
    mapUnsupportedSent = false;
  }
  sender = opts.sender;
}

export function vercelEnv(): string | undefined {
  return process.env.NEXT_PUBLIC_VERCEL_ENV ?? process.env.VERCEL_ENV;
}

/** Page views (and the analytics script) only on the production site. */
export function allowPageViews(): boolean {
  return vercelEnv() === 'production';
}

/**
 * Custom events stay off unless the production flag is explicitly "1".
 * Unset, "0", or any other value sends nothing.
 */
export function allowCustomEvents(): boolean {
  return allowPageViews() && process.env.NEXT_PUBLIC_ANALYTICS_EVENTS === '1';
}

/** Drop preview and local events even if the script were loaded. */
export const beforeSend: BeforeSend = (event: BeforeSendEvent) => (allowPageViews() ? event : null);

export function zoomBand(zoom: number): ZoomBand {
  if (!Number.isFinite(zoom) || zoom < 9) return 'z0-8';
  if (zoom < 12) return 'z9-11';
  if (zoom < 15) return 'z12-14';
  return 'z15+';
}

/** Same shape as the search box's "A to B" parser, without importing server code. */
export function isJourneyQuery(q: string): boolean {
  return /^(?:from\s+)?.+?\s+(?:to|->|→)\s+.+?(?:\s+(?:at\s+)?(?:\d{1,2})[:.]?\d{2})?$/i.test(q.trim());
}

export function classifySearch(opts: { journey: boolean; stations: number; trains: number }): { kind: SearchKind; results: number } {
  const stations = Math.max(0, Math.floor(opts.stations) || 0);
  const trains = Math.max(0, Math.floor(opts.trains) || 0);
  const results = Math.min(stations + trains, RESULTS_MAX);
  let kind: SearchKind;
  if (opts.journey && trains > 0 && stations === 0) kind = 'journey';
  else if (stations > 0 && trains > 0) kind = 'mixed';
  else if (stations > 0) kind = 'station';
  else if (trains > 0) kind = 'train';
  else kind = 'none';
  return { kind, results };
}

function allowedString(v: unknown, allowed: Set<string>): string | undefined {
  return typeof v === 'string' && allowed.has(v) ? v : undefined;
}

function allowedCount(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return undefined;
  return Math.min(v, RESULTS_MAX);
}

const SCHEMA: Record<AnalyticsEventName, Record<string, (v: unknown) => string | number | boolean | undefined> | null> = {
  search: {
    kind: (v) => allowedString(v, SEARCH_KIND_SET),
    results: allowedCount,
  },
  train_card_open: {
    source: (v) => allowedString(v, CARD_SOURCE_SET),
  },
  map_interact: {
    zoom_band: (v) => allowedString(v, ZOOM_BAND_SET),
  },
  share_create: null,
  share_view: null,
  share_expired_view: null,
  map_unsupported: null,
  follow_train: null,
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Accept only fixed event names and fixed property values. Unknown or free text is dropped. */
export function sanitizeEvent(name: unknown, data?: unknown): SanitizedEvent | null {
  if (typeof name !== 'string' || !EVENT_SET.has(name)) return null;
  const eventName = name as AnalyticsEventName;
  const schema = SCHEMA[eventName];
  if (!schema) {
    if (data == null) return { name: eventName };
    if (!isPlainObject(data) || Object.keys(data).length > 0) return null;
    return { name: eventName };
  }
  if (!isPlainObject(data)) return null;
  const keys = Object.keys(schema);
  if (Object.keys(data).some((k) => !keys.includes(k))) return null;
  const out: AnalyticsProps = {};
  for (const key of keys) {
    if (!(key in data)) return null;
    const value = schema[key]!(data[key]);
    if (value === undefined) return null;
    out[key] = value;
  }
  return { name: eventName, data: out };
}

function send(event: SanitizedEvent): void {
  const go = sender ?? ((n, d) => vercelTrack(n, d));
  go(event.name, event.data);
}

/** Custom-event entry point used by the app. Sends nothing unless the flag is on in production. */
export function track(name: unknown, data?: unknown): void {
  if (!allowCustomEvents()) return;
  const event = sanitizeEvent(name, data);
  if (!event) return;
  send(event);
}

/** First user pan or zoom in this visit, with a coarse zoom band only. */
export function trackMapInteract(zoom: number): void {
  if (mapInteracted) return;
  mapInteracted = true;
  track('map_interact', { zoom_band: zoomBand(zoom) });
}

export function trackMapUnsupported(): void {
  if (mapUnsupportedSent) return;
  mapUnsupportedSent = true;
  track('map_unsupported');
}

export function hasWebGL(): boolean {
  try {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl'));
  } catch {
    return false;
  }
}
