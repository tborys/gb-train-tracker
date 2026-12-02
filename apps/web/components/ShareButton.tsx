'use client';

import { useMemo, useState, useSyncExternalStore } from 'react';
import { canShare, type ServiceCard } from '@gbtt/shared';
import { fmtTime } from '@/lib/format';
import { alightOptions, forgetShare, rememberShare, shareApi, ShareError, sharesFor, type ShareConfig } from '@/lib/share-client';
import { track } from '@/lib/analytics';

const SHEET_TEXT = 'Anyone with this link can see this train until shortly after it arrives.';

/** Re-render when this tab changes the stored shares (localStorage has no same-tab event). */
let storeVersion = 0;
const listeners = new Set<() => void>();
function bump() {
  storeVersion++;
  listeners.forEach((l) => l());
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

async function openShareSheet(url: string): Promise<'shared' | 'copied' | 'manual'> {
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Follow my train', text: SHEET_TEXT, url });
      return 'shared';
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return 'manual';
      // NotAllowedError when the tap is too old (the link took a moment): fall through to copy
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    return 'copied';
  } catch {
    return 'manual';
  }
}

export default function ShareButton({ card, config, now }: { card: ServiceCard; config: ShareConfig; now: number }) {
  const api = useMemo(() => shareApi(config), [config]);
  const options = alightOptions(card);
  const [alight, setAlight] = useState('');
  const [expiry, setExpiry] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const version = useSyncExternalStore(subscribe, () => storeVersion, () => 0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const mine = useMemo(() => (typeof window === 'undefined' ? [] : sharesFor(localStorage, card.serviceId, now)), [card.serviceId, now, version]);

  const shareable = canShare(card);
  if (!api || (!shareable && !mine.length)) return null;

  async function create() {
    if (!api) return;
    setError(null);
    setNote(null);
    setBusy(true);
    try {
      const s = await api.create(card.serviceId, alight || null, expiry || undefined);
      const url = `${window.location.origin}${s.path}`;
      if (s.revokeKey) {
        const stop = options.find((o) => o.tiploc === alight);
        rememberShare(localStorage, { token: s.token, revokeKey: s.revokeKey, serviceId: card.serviceId, alightName: stop?.name, expiresAt: s.hardExpiresAt }, Date.now());
        bump();
      }
      setLink(url);
      setBusy(false);
      track('share_create');
      if ((await openShareSheet(url)) === 'copied') setNote('Link copied.');
    } catch (e) {
      setError(e instanceof ShareError ? e.message : 'Sharing failed, try again.');
      setBusy(false);
    }
  }

  async function stop(token: string, revokeKey: string) {
    if (!api) return;
    setError(null);
    try {
      await api.revoke(token, revokeKey);
      forgetShare(localStorage, token);
      bump();
      if (link?.endsWith(token)) setLink(null);
      setNote('Sharing stopped. The link now shows "This journey has ended".');
    } catch {
      setError('Could not stop sharing, try again.');
    }
  }

  return (
    <div className="share">
      {shareable ? (
        <>
          <div className="share-row">
            <button className="btn primary" onClick={create} disabled={busy}>
              {busy ? 'Creating link…' : 'Share this journey'}
            </button>
            {options.length ? (
              <label className="demo-expiry">
                <span>I get off at</span>
                <select value={alight} onChange={(e) => setAlight(e.target.value)}>
                  <option value="">{card.destination.name} (end of journey)</option>
                  {options.map((c) => (
                    <option key={c.tiploc} value={c.tiploc}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {config.mode === 'mock' ? (
              <label className="demo-expiry">
                <span>Demo expiry</span>
                <select value={expiry} onChange={(e) => setExpiry(e.target.value)}>
                  <option value="">Normal (30 min after arrival)</option>
                  <option value="60s">60 seconds</option>
                  <option value="5m">5 minutes</option>
                </select>
              </label>
            ) : null}
          </div>
          <p className="muted small">{SHEET_TEXT}</p>
        </>
      ) : null}
      {error ? <p className="error" role="alert">{error}</p> : null}
      {link ? (
        <div className="share-link">
          <input readOnly value={link} aria-label="Share link" onFocus={(e) => e.currentTarget.select()} />
          {typeof navigator !== 'undefined' && 'share' in navigator ? (
            <button className="btn" onClick={() => void openShareSheet(link)}>
              Share
            </button>
          ) : null}
          <button
            className="btn"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(link);
                setNote('Link copied.');
              } catch {
                setNote('Select the link and copy it.');
              }
            }}
          >
            Copy
          </button>
        </div>
      ) : null}
      {note ? <p className="muted small" role="status">{note}</p> : null}
      {mine.length ? (
        <ul className="my-shares" aria-label="Links you shared for this train">
          {mine.map((s) => (
            <li key={s.token}>
              <span className="small">
                Shared{s.alightName ? ` to ${s.alightName}` : ''}, works until {fmtTime(s.expiresAt)} at the latest
              </span>
              <button className="btn" onClick={() => void stop(s.token, s.revokeKey)}>
                Stop sharing
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
