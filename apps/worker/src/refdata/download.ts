/**
 * Downloads. Network Rail files use the NROD account (HTTP Basic auth, from
 * the environment only); the server redirects to a pre-signed storage URL,
 * which is fetched WITHOUT the Authorization header. NaPTAN needs no auth.
 * Nothing here logs credentials; errors carry status codes and host names only.
 */
import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

export const NROD_BASE = 'https://publicdatafeeds.networkrail.co.uk/ntrod';

export const NR_FILES = {
  CORPUS: `${NROD_BASE}/SupportingFileAuthenticate?type=CORPUS`,
  SMART: `${NROD_BASE}/SupportingFileAuthenticate?type=SMART`,
  SCHEDULE_FULL: `${NROD_BASE}/CifFileAuthenticate?type=CIF_ALL_FULL_DAILY&day=toc-full`,
  /** daily update for a weekday: mon..sun */
  scheduleUpdate: (day: 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun') =>
    `${NROD_BASE}/CifFileAuthenticate?type=CIF_ALL_UPDATE_DAILY&day=toc-update-${day}`,
} as const;

export const NAPTAN_STOPS_CSV = 'https://naptan.api.dft.gov.uk/v1/access-nodes?dataFormat=csv';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class DownloadError extends Error {
  override name = 'DownloadError';
}

export async function fetchFollowingRedirectsWithoutAuth(
  url: string,
  creds: { username: string; password: string } | null,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (creds) headers.authorization = 'Basic ' + Buffer.from(`${creds.username}:${creds.password}`).toString('base64');
  let res = await fetchImpl(url, { headers, redirect: 'manual' });
  for (let hops = 0; hops < 5 && res.status >= 300 && res.status < 400; hops++) {
    const loc = res.headers.get('location');
    if (!loc) break;
    const next = new URL(loc, url);
    // credentials stay with the Network Rail host only
    res = await fetchImpl(next.href, { redirect: 'manual' });
  }
  if (!res.ok || !res.body) throw new DownloadError(`download failed: HTTP ${res.status} from ${new URL(url).host}`);
  return res;
}

export async function downloadToFile(
  url: string,
  dest: string,
  creds: { username: string; password: string } | null,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const res = await fetchFollowingRedirectsWithoutAuth(url, creds, fetchImpl);
  mkdirSync(dirname(dest), { recursive: true });
  await pipeline(Readable.fromWeb(res.body as WebReadableStream), createWriteStream(dest));
}
