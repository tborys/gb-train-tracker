'use client';

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ATTRIBUTION, svcChannel, type PosPayload, type ServiceCard, type StationInfo } from '@gbtt/shared';
import Attribution from './Attribution';
import TrainCard from './TrainCard';
import BottomSheet from './BottomSheet';
import { fmtTime } from '@/lib/format';
import { finalNote, nextCheckIn, shareApi, viewState, watchShareToken, type ShareConfig, type ShareRecord } from '@/lib/share-client';
import { applySvc } from '@/lib/live';
import { useLiveChannels } from '@/lib/use-live';
import { useBarHeights } from '@/lib/use-bar-heights';
import { ANALYTICS_NOTICE, track } from '@/lib/analytics';

const MapView = dynamic(() => import('./MapView'), { ssr: false });

/** Without Realtime the card is polled for this one train; with `svc:<service_id>` live it is only re-read for its calling points. */
const CARD_POLL_MS = 10_000;
const LIVE_REFRESH_MS = 60_000;
const RETRY_MS = 10_000;

type Resolved = { state: 'loading' } | { state: 'ended' } | { state: 'live' | 'final'; record: ShareRecord };

export function EndedPage() {
  return (
    <main className="ended">
      <h1>This journey has ended.</h1>
      <p>Shared train links stop working shortly after the journey finishes. If you were expecting to see a live train, ask the sender for a new link.</p>
      <p className="muted small">{ATTRIBUTION.unofficial}</p>
      <p className="muted small">
        {ATTRIBUTION.networkRail} {ATTRIBUTION.nationalRail} {ATTRIBUTION.naptan} {ATTRIBUTION.osm}.
      </p>
      <p className="muted small">{ANALYTICS_NOTICE}</p>
    </main>
  );
}

async function fetchCard(serviceId: string): Promise<ServiceCard | null> {
  try {
    const r = await fetch(`/api/service/${encodeURIComponent(serviceId)}`, { cache: 'no-store', referrerPolicy: 'no-referrer' });
    return r.ok ? ((await r.json()) as ServiceCard) : null;
  } catch {
    return null;
  }
}

export default function ShareView({ config }: { config: ShareConfig }) {
  const [res, setRes] = useState<Resolved>({ state: 'loading' });
  const [card, setCard] = useState<ServiceCard | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const appRef = useBarHeights();

  // The token lives in the URL fragment, so it is never sent in a request URL.
  // A new fragment is a new journey: drop the old one and resolve again.
  const [token, setToken] = useState<string | null>(null);
  useEffect(
    () =>
      watchShareToken(window, (t) => {
        setToken(t);
        setRes({ state: 'loading' });
        setCard(null);
      }),
    [],
  );

  // Is the link still live? resolve_share every 60 s and just after live_until (design §7.1).
  useEffect(() => {
    if (token === null) return;
    const demoExpiry = new URLSearchParams(window.location.search).get('demoExpiry') ?? undefined;
    const api = shareApi(config);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const check = async () => {
      if (!api || !token) return setRes({ state: 'ended' });
      let record: ShareRecord | null;
      try {
        record = await api.resolve(token, demoExpiry);
      } catch {
        if (!stopped) timer = setTimeout(check, RETRY_MS); // network blip: keep what we show
        return;
      }
      if (stopped) return;
      const v = viewState(record, Date.now());
      if (v.state === 'ended') return setRes({ state: 'ended' });
      setRes({ state: v.state, record: v.record });
      timer = setTimeout(check, nextCheckIn(v.record, Date.now()));
    };
    void check();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [config, token]);

  // Once per token and outcome: a valid share, an expired one, and live following.
  const seenShare = useRef({ token: null as string | null, view: false, expired: false, follow: false });
  useEffect(() => {
    if (res.state === 'loading') return;
    if (seenShare.current.token !== token) seenShare.current = { token, view: false, expired: false, follow: false };
    if (res.state === 'ended') {
      if (!seenShare.current.expired) {
        seenShare.current.expired = true;
        track('share_expired_view');
      }
      return;
    }
    if (!seenShare.current.view) {
      seenShare.current.view = true;
      track('share_view');
    }
    if (res.state === 'live' && !seenShare.current.follow) {
      seenShare.current.follow = true;
      track('follow_train');
    }
  }, [res, token]);

  // The train itself: polled while live; fetched once more for the final state, then frozen.
  const serviceId = res.state === 'live' || res.state === 'final' ? res.record.serviceId : null;
  const following = res.state === 'live';
  const [cardNonce, setCardNonce] = useState(0);
  const cardRef = useRef(card);
  useEffect(() => {
    cardRef.current = card;
  }, [card]);
  const onPos = useCallback((ch: string, p: PosPayload) => {
    const c = cardRef.current;
    if (!c || svcChannel(c.serviceId) !== ch) return;
    const next = applySvc(c, p, Date.now());
    if (next !== c) {
      cardRef.current = next;
      setCard(next);
      setNow(Date.now());
    }
    if (next.status !== c.status || next.delayMin !== c.delayMin) setCardNonce((n) => n + 1);
  }, []);
  const channels = useMemo(() => (following && serviceId ? [svcChannel(serviceId)] : []), [following, serviceId]);
  const rt = useLiveChannels(config, channels, onPos);
  const svcLive = following && !!serviceId && rt.connected && rt.joined.has(svcChannel(serviceId));
  useEffect(() => {
    if (!serviceId) return;
    let stopped = false;
    const load = async () => {
      const c = await fetchCard(serviceId);
      if (stopped) return;
      if (c) setCard(c);
      setNow(Date.now());
    };
    void load();
    if (!following) return () => void (stopped = true);
    const t = setInterval(load, svcLive ? LIVE_REFRESH_MS : CARD_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [serviceId, following, svcLive, cardNonce]);

  // No position left (it ended a while ago): centre on where the journey ended instead.
  const endTiploc = card && !card.position && res.state === 'final' ? (res.record.alightTiploc ?? card.destination.tiploc) : null;
  const [endStation, setEndStation] = useState<{ tiploc: string; station: StationInfo | null } | null>(null);
  useEffect(() => {
    if (!endTiploc) return;
    let stopped = false;
    void fetch('/api/stations', { referrerPolicy: 'no-referrer' })
      .then((r) => (r.ok ? (r.json() as Promise<StationInfo[]>) : []))
      .catch(() => [] as StationInfo[])
      .then((all) => !stopped && setEndStation({ tiploc: endTiploc, station: all.find((s) => s.tiploc === endTiploc) ?? null }));
    return () => void (stopped = true);
  }, [endTiploc]);

  // stable array: only changes when the position does (avoids restarting the tween and camera)
  const posKey = card?.position ? `${card.position.lat},${card.position.lon},${card.position.label},${card.position.state},${card.position.segment?.from},${card.position.segment?.to}` : '';
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const trains = useMemo(() => (card?.position ? [card.position] : []), [posKey]);

  if (res.state === 'ended') return <EndedPage />;
  if (res.state === 'loading' || !card || (endTiploc && endStation?.tiploc !== endTiploc)) return <main className="ended"><p className="muted">Loading…</p></main>;
  const end = endTiploc ? endStation?.station : null;

  const note = res.state === 'final' && res.record.endedReason ? finalNote(res.record.endedReason, card, res.record) : undefined;
  return (
    <div className="app share-app has-sheet" ref={appRef}>
      <MapView
        trains={trains}
        stations={end ? [end] : []}
        selectedId={card.serviceId}
        follow
        initialZoom={card.position || end ? 10 : undefined}
        initialCenter={card.position ? [card.position.lon, card.position.lat] : end ? [end.lon, end.lat] : undefined}
      />
      <div className="top">
        <header className="topbar">
          <div className="brand">
            <h1 className="title">Following {card.headcode}</h1>
            {card.demo ? <span className="pill demo-pill">Demo data — not live</span> : null}
          </div>
        </header>
      </div>
      <div className="bottom">
        <Attribution demo={card.demo} />
      </div>
      <BottomSheet label="Train details" openKey={card.serviceId} className="share-sheet">
        <TrainCard card={card} now={now} finalNote={note} alightTiploc={res.record.alightTiploc} />
        {res.state === 'final' ? <p className="muted small pad">This link stops working at {fmtTime(res.record.liveUntil)}.</p> : null}
      </BottomSheet>
    </div>
  );
}
