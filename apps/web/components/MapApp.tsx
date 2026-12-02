'use client';

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ATTRIBUTION, parseChannel, svcChannel, tileChannel, tilesForBounds, type PosPayload, type ServiceCard, type Snapshot, type StationInfo, type TrainView } from '@gbtt/shared';
import type { DemoHighlight, DepartureRow, TrainSearchHit } from '@gbtt/shared/mock';
import TrainCard from './TrainCard';
import BottomSheet from './BottomSheet';
import type { MapViewport } from './MapView';
import Attribution from './Attribution';
import { fmtTime } from '@/lib/format';
import { searchHitStatus, trainStatusText, trainsInView } from '@/lib/train-list';
import { useBarHeights } from '@/lib/use-bar-heights';
import type { ShareConfig } from '@/lib/share-client';
import { applyPos, applySnapshot, applySvc, dropRealtime, emptyLive, keepWatched, liveTrains, subscriptionFor, unknownTrains } from '@/lib/live';
import { liveDebug, useLiveChannels } from '@/lib/use-live';
import { classifySearch, isJourneyQuery, track, type CardSource } from '@/lib/analytics';

const MapView = dynamic(() => import('./MapView'), { ssr: false });

const POLL_MS = 10_000;
/** Zoomed out there is no Realtime: the national snapshot is re-fetched every 20 s (design §6.2). */
const NATIONAL_POLL_MS = 20_000;
/** From this zoom the client asks for the visible z8 tiles only. */
const TILE_ZOOM_FROM = 9;
/**
 * While Realtime carries the positions, the snapshot and card are still
 * re-read this often for what Realtime does not send: position in words,
 * calling points, new trains' details.
 */
const LIVE_REFRESH_MS = 60_000;
/** a train Realtime reports that the snapshot does not describe yet fetches the snapshot again, at most this often */
const UNKNOWN_REFETCH_MS = 5_000;

/** National snapshot, or only the tiles in view when zoomed in. */
function snapshotUrl(view: MapViewport | null): { url: string; every: number } {
  const tiles = view && view.zoom >= TILE_ZOOM_FROM ? tilesForBounds(view) : null;
  return tiles ? { url: `/api/snapshot?tile=${tiles.join(',')}`, every: POLL_MS } : { url: '/api/snapshot', every: NATIONAL_POLL_MS };
}

type Panel =
  | { kind: 'none' }
  | { kind: 'train'; id: string }
  | { kind: 'station'; station: StationInfo }
  | { kind: 'guide' }
  | { kind: 'list' };

/** the list beside the map stops here; zooming in lists the rest */
const LIST_MAX = 100;

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const r = await fetch(url, { cache: 'no-store' });
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

function useNow(ms = 15_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function SearchBox({ onStation, onTrain }: { onStation: (s: StationInfo) => void; onTrain: (id: string) => void }) {
  const [q, setQ] = useState('');
  const [res, setRes] = useState<{ stations: StationInfo[]; trains: TrainSearchHit[] } | null>(null);
  useEffect(() => {
    if (q.trim().length < 2) return;
    const query = q.trim();
    const h = setTimeout(async () => {
      const next = await getJson<{ stations: StationInfo[]; trains: TrainSearchHit[] }>(`/api/search?q=${encodeURIComponent(query)}`);
      setRes(next);
      if (next) track('search', classifySearch({ journey: isJourneyQuery(query), stations: next.stations.length, trains: next.trains.length }));
    }, 200);
    return () => clearTimeout(h);
  }, [q]);
  const results = q.trim().length < 2 ? null : res;
  const clear = () => {
    setQ('');
    setRes(null);
  };
  return (
    <div className="search" role="search" aria-label="Stations and trains">
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Station, headcode or York to London"
        aria-label="Search stations or trains"
        autoComplete="off"
      />
      {results && (results.stations.length || results.trains.length) ? (
        <ul className="results" aria-label="Search results">
          {results.stations.map((s) => (
            <li key={s.tiploc}>
              <button
                onClick={() => {
                  onStation(s);
                  clear();
                }}
              >
                <span>{s.name}</span>
                <span className="muted">{s.crs}</span>
              </button>
            </li>
          ))}
          {results.trains.map((t) => (
            <li key={t.serviceId}>
              <button
                onClick={() => {
                  onTrain(t.serviceId);
                  clear();
                }}
              >
                <span>
                  <strong>{t.headcode}</strong> {fmtTime(t.departs)} {t.origin} → {t.destination}
                </span>
                <span className={t.status === 'cancelled' || t.cutShortAt ? 'cancel-text' : 'muted'}>{searchHitStatus(t)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : results ? (
        <ul className="results" aria-label="Search results">
          <li className="muted pad">No matches</li>
        </ul>
      ) : null}
    </div>
  );
}

function Departures({ station, demo, onTrain }: { station: StationInfo; demo: boolean; onTrain: (id: string) => void }) {
  const [rows, setRows] = useState<DepartureRow[] | null>(null);
  useEffect(() => {
    let live = true;
    const load = async () => {
      const r = await getJson<{ departures: DepartureRow[] }>(`/api/search?crs=${encodeURIComponent(station.crs ?? '')}`);
      if (live) setRows(r?.departures ?? []);
    };
    void load();
    const t = setInterval(load, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [station.crs]);
  return (
    <section className="card">
      <header className="card-head">
        <div className="card-title">
          <span className="headcode">{station.name}</span>
          <span className="operator">{station.crs}</span>
        </div>
        <div className="route">Departures, next 90 minutes</div>
      </header>
      {rows === null ? <p className="muted">Loading…</p> : rows.length === 0 ? <p className="muted">{demo ? 'No departures in the demo timetable.' : 'No departures in the next 90 minutes.'}</p> : null}
      <ul className="departures">
        {rows?.map((d) => (
          <li key={d.serviceId}>
            <button onClick={() => onTrain(d.serviceId)}>
              <span className="time">
                {d.delayed && !d.cancelled ? (
                  <>
                    <s>{fmtTime(d.schedDep)}</s> <span className="expected">Delayed</span>
                  </>
                ) : d.expDep !== undefined && fmtTime(d.expDep) !== fmtTime(d.schedDep) ? (
                  <>
                    <s>{fmtTime(d.schedDep)}</s> <span className="expected">{fmtTime(d.expDep)}<span className="small"> exp</span></span>
                  </>
                ) : (
                  fmtTime(d.schedDep)
                )}
              </span>
              <span className="dest">
                {d.destination}
                <span className="muted small"> {d.headcode} · {d.operator}</span>
                {d.cancelled && d.reason ? <span className="dep-reason small">{d.reason}</span> : null}
              </span>
              <span className={d.cancelled ? 'cancel-text' : d.bookedPlatform ? 'plat-changed' : 'muted'}>
                {d.cancelled ? 'Cancelled' : d.platform ? `Plat ${d.platform}` : ''}
                {!d.cancelled && d.bookedPlatform ? <span className="small"> (was {d.bookedPlatform})</span> : null}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {rows?.length ? (
        <p className="muted small times-note">{rows.some((d) => d.darwin) ? ATTRIBUTION.darwinTimesNote : ATTRIBUTION.timesNote}</p>
      ) : null}
    </section>
  );
}

function TrainList({ trains, view, onTrain }: { trains: TrainView[]; view: MapViewport | null; onTrain: (id: string) => void }) {
  const rows = trainsInView(trains, view);
  return (
    <section className="card" aria-labelledby="train-list-title">
      <header className="card-head">
        <div className="card-title">
          <h2 className="headcode" id="train-list-title">Trains in view</h2>
        </div>
        <div className="route">{rows.length === 1 ? '1 train' : `${rows.length} trains`} on this part of the map</div>
      </header>
      {rows.length === 0 ? <p className="muted">No trains here. Zoom out or move the map.</p> : null}
      <ul className="departures train-list">
        {rows.slice(0, LIST_MAX).map((t) => (
          <li key={t.serviceId}>
            <button onClick={() => onTrain(t.serviceId)}>
              <span className="time">
                <strong>{t.headcode}</strong>
              </span>
              <span className="dest">
                {t.destination.name}
                <span className="muted small"> from {t.origin.name} · {t.positionText}</span>
              </span>
              <span className={t.status === 'cancelled' ? 'cancel-text' : t.state === 'faded' ? 'muted' : ''}>{trainStatusText(t)}</span>
            </button>
          </li>
        ))}
      </ul>
      {rows.length > LIST_MAX ? <p className="muted small">{rows.length - LIST_MAX} more. Zoom in to list them.</p> : null}
    </section>
  );
}

function Guide({ onTrain }: { onTrain: (id: string) => void }) {
  const [items, setItems] = useState<DemoHighlight[] | null>(null);
  useEffect(() => {
    void getJson<DemoHighlight[]>('/api/highlights').then((h) => setItems(h ?? []));
  }, []);
  return (
    <section className="card">
      <header className="card-head">
        <div className="card-title">
          <span className="headcode">Demo guide</span>
        </div>
        <div className="route">{ATTRIBUTION.demo}</div>
      </header>
      <ul className="legend">
        <li><span className="swatch live" aria-hidden>▲</span> Live: position from a train describer berth in the last 3 minutes</li>
        <li><span className="swatch est" aria-hidden>△</span> Estimated: between timing-point reports, timed from the timetable or a National Rail forecast</li>
        <li><span className="swatch faded" aria-hidden>△</span> Faded: no report for over 10 minutes</li>
      </ul>
      <p className="muted small">Try these right now:</p>
      <ul className="departures">
        {items?.map((h) => (
          <li key={h.kind}>
            <button onClick={() => onTrain(h.serviceId)}>
              <span className={`badge kind-${h.kind}`}>{h.kind}</span>
              <span className="dest">{h.text}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function MapApp() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [stations, setStations] = useState<StationInfo[]>([]);
  const [panel, setPanel] = useState<Panel>({ kind: 'none' });
  const [card, setCard] = useState<ServiceCard | null>(null);
  const [error, setError] = useState(false);
  const now = useNow();
  const selectedId = panel.kind === 'train' ? panel.id : null;
  const [view, setView] = useState<MapViewport | null>(null);

  const [shareConfig, setShareConfig] = useState<ShareConfig | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void getJson<ShareConfig>('/api/share/config').then((c) => live && c && setShareConfig(c));
    return () => {
      live = false;
    };
  }, []);

  // Live layer (design §6): the snapshot is the base, Realtime deltas merge on top by service id.
  const liveRef = useRef(emptyLive());
  const [trains, setTrains] = useState<TrainView[]>([]);
  const [snapNonce, setSnapNonce] = useState(0);
  const [cardNonce, setCardNonce] = useState(0);
  const lastUnknownFetch = useRef(0);
  const cardRef = useRef(card);
  useEffect(() => {
    cardRef.current = card;
  }, [card]);
  const sub = useMemo(() => subscriptionFor(view, selectedId), [view, selectedId]);
  const subRef = useRef(sub);
  const redraw = useCallback(() => setTrains(liveTrains(liveRef.current, Date.now())), []);
  const onPos = useCallback(
    (ch: string, p: PosPayload) => {
      const changed = applyPos(liveRef.current, ch, p);
      const c = cardRef.current;
      if (c && parseChannel(ch)?.kind === 'svc' && svcChannel(c.serviceId) === ch) {
        const next = applySvc(c, p, Date.now());
        if (next !== c) {
          cardRef.current = next;
          setCard(next);
        }
        // calling points are not on the channel: re-read the card when its status or delay moves
        if (next.status !== c.status || next.delayMin !== c.delayMin) setCardNonce((n) => n + 1);
      }
      if (changed) redraw();
      if (unknownTrains(liveRef.current, subRef.current).length && Date.now() - lastUnknownFetch.current > UNKNOWN_REFETCH_MS) {
        lastUnknownFetch.current = Date.now();
        setSnapNonce((n) => n + 1);
      }
    },
    [redraw],
  );
  const rt = useLiveChannels(shareConfig, sub.channels, onPos);
  const tilesLive = rt.connected && sub.tiles.length > 0 && sub.tiles.every((t) => rt.joined.has(tileChannel(t)));
  const cardLive = rt.connected && !!selectedId && rt.joined.has(svcChannel(selectedId));

  useEffect(() => {
    subRef.current = sub;
    keepWatched(liveRef.current, sub);
  }, [sub]);
  // socket down: anything Realtime said may be stale, so the snapshot alone again, polled as before
  useEffect(() => {
    if (rt.connected) return;
    dropRealtime(liveRef.current);
    redraw();
  }, [rt.connected, redraw]);

  const snapshot = snapshotUrl(view);
  const snapUrl = snapshot.url;
  const snapEvery = tilesLive ? LIVE_REFRESH_MS : snapshot.every;
  useEffect(() => {
    let live = true;
    const load = async () => {
      const s = await getJson<Snapshot>(snapUrl);
      if (!live) return;
      if (s) {
        applySnapshot(liveRef.current, s);
        setSnap(s);
        redraw();
        setError(false);
      } else setError(true);
    };
    void load();
    const t = setInterval(load, snapEvery);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [snapUrl, snapEvery, snapNonce, redraw]);
  useEffect(() => liveDebug(tilesLive ? 'tiles live over Realtime' : 'tiles polled', { tiles: sub.tiles.length, every: snapEvery }), [tilesLive, sub.tiles.length, snapEvery]);

  useEffect(() => {
    let live = true;
    void getJson<StationInfo[]>('/api/stations').then((s) => live && s && setStations(s));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (!selectedId) return;
    let live = true;
    const load = async () => {
      const c = await getJson<ServiceCard>(`/api/service/${encodeURIComponent(selectedId)}`);
      if (live) setCard(c);
    };
    void load();
    // while svc:<id> is live the card moves with it, and is only re-read for its calling points
    const t = setInterval(load, cardLive ? LIVE_REFRESH_MS : POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [selectedId, cardLive, cardNonce]);

  const openTrain = useCallback((id: string | null, source: CardSource = 'map') => {
    if (id) track('train_card_open', { source });
    setCard(null);
    setPanel(id ? { kind: 'train', id } : { kind: 'none' });
  }, []);

  // keyboard users land in the sheet when it opens and back where they were when it closes
  const opener = useRef<HTMLElement | null>(null);
  const open = panel.kind !== 'none';
  const panelKey = panel.kind === 'train' ? `train:${panel.id}` : panel.kind === 'station' ? `station:${panel.station.crs ?? panel.station.tiploc}` : panel.kind;
  useEffect(() => {
    if (!open) {
      opener.current?.focus({ preventScroll: true });
      opener.current = null;
      return;
    }
    if (!opener.current && document.activeElement instanceof HTMLElement && document.activeElement !== document.body) opener.current = document.activeElement;
    if (opener.current && !document.getElementById('sheet-body')?.contains(document.activeElement)) document.getElementById('sheet-body')?.focus({ preventScroll: true });
  }, [open, panelKey]);
  const appRef = useBarHeights();
  const toggle = (kind: 'guide' | 'list') => setPanel(panel.kind === kind ? { kind: 'none' } : { kind });

  const demo = snap?.demo ?? true;
  const paused = snap ? snap.paused : false;
  const trainCount = trains.length;

  return (
    <div className={`app ${paused ? 'is-paused' : ''} ${open ? 'has-sheet' : ''}`} ref={appRef}>
      <MapView trains={trains} stations={stations} selectedId={selectedId} onSelect={openTrain} onView={setView} />
      <div className="top">
        <header className="topbar">
          <div className="brand">
            <h1 className="title">GB trains</h1>
            {demo ? <span className="pill demo-pill">Demo data — not live</span> : <span className="pill live-pill">{snap?.mode === 'sqlite' ? 'Live (local)' : 'Live'}</span>}
          </div>
          <div className="count" aria-live="polite">
            {trainCount} trains shown
          </div>
        </header>
        {paused ? (
          <div className="banner paused" role="status">
            <span aria-hidden>⏸ </span>Live data paused — the feed worker has not reported for over 2 minutes. Positions are not updating.
          </div>
        ) : error ? (
          <div className="banner paused" role="status">
            <span aria-hidden>⚠ </span>Cannot reach the server. Retrying…
          </div>
        ) : null}
      </div>
      <div className="bottom">
        <nav className="dock" aria-label="Search and lists">
          <SearchBox onStation={(s) => setPanel({ kind: 'station', station: s })} onTrain={(id) => openTrain(id, 'search')} />
          <button className="btn" onClick={() => toggle('list')} aria-expanded={panel.kind === 'list'} aria-controls="sheet-body" aria-label="List trains in view">
            List
          </button>
          <button className="btn guide-btn" onClick={() => toggle('guide')} aria-expanded={panel.kind === 'guide'} aria-controls="sheet-body">
            {demo ? 'Guide' : 'Legend'}
          </button>
        </nav>
        <Attribution demo={demo} />
      </div>
      {open ? (
        <BottomSheet label="Details" onClose={() => setPanel({ kind: 'none' })} openKey={panelKey}>
          {panel.kind === 'train' ? (
            card ? (
              <TrainCard card={card} now={now} share={shareConfig} />
            ) : (
              <p className="muted pad">Loading…</p>
            )
          ) : panel.kind === 'station' ? (
            <Departures station={panel.station} demo={demo} onTrain={(id) => openTrain(id, 'departures')} />
          ) : panel.kind === 'list' ? (
            <TrainList trains={trains} view={view} onTrain={(id) => openTrain(id, 'list')} />
          ) : (
            <Guide onTrain={(id) => openTrain(id, 'guide')} />
          )}
        </BottomSheet>
      ) : null}
    </div>
  );
}
