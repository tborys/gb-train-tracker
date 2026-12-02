'use client';

import { useEffect, useRef } from 'react';
import type { GeoJSONSource, Map as MlMap, Popup, StyleSpecification } from 'maplibre-gl';
import type { FeatureCollection, Point } from 'geojson';
import type { StationInfo, TrainView } from '@gbtt/shared';
import { ageText } from '@gbtt/shared';
import { delayText, labelText } from '@/lib/format';
import { TrainLayer } from './train-layer';
import { stationsByCrs } from '@/lib/stations';
import { hasWebGL, trackMapInteract, trackMapUnsupported } from '@/lib/analytics';

const STYLE_URL = process.env.NEXT_PUBLIC_BASEMAP_STYLE ?? 'https://tiles.openfreemap.org/styles/dark';
const FALLBACK_STYLE: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#0d1220' } }],
};
const GB_CENTER: [number, number] = [-2.6, 53.6];
const GB_BOUNDS: [[number, number], [number, number]] = [
  [-6.3, 50.0],
  [1.8, 58.6],
];
const TAP_RADIUS = 22; // px: 44 px tap target

export interface MapViewProps {
  trains: TrainView[];
  stations: StationInfo[];
  selectedId?: string | null;
  onSelect?: (id: string | null) => void;
  /** keep the selected train centred (share view) */
  follow?: boolean;
  initialZoom?: number;
  /** [lon, lat] to start at (share view) */
  initialCenter?: [number, number];
  /** the visible area after each pan or zoom, for tile snapshots */
  onView?: (view: MapViewport) => void;
}

export interface MapViewport {
  zoom: number;
  west: number;
  south: number;
  east: number;
  north: number;
}

function popupContent(t: TrainView): HTMLElement {
  const el = document.createElement('div');
  el.className = 'popup';
  const line = (cls: string, text: string) => {
    const d = document.createElement('div');
    d.className = cls;
    d.textContent = text;
    el.appendChild(d);
  };
  line('popup-title', `${t.headcode} · ${t.operator}`);
  line('', `${t.origin.name} → ${t.destination.name}`);
  line(t.label === 'live' ? 'tag tag-live' : 'tag tag-est', `${labelText(t)}${t.delayMin !== null ? ` · ${delayText(t.delayMin)}` : ''}`);
  line('', t.positionText);
  line('muted', ageText(t.observedAt, Date.now()));
  return el;
}

export default function MapView({ trains, stations, selectedId, onSelect, follow, initialZoom, initialCenter, onView }: MapViewProps) {
  const initialCenterRef = useRef(initialCenter);
  const followRef = useRef(follow);
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MlMap | null>(null);
  const readyRef = useRef(false);
  const trainsRef = useRef<TrainView[]>(trains);
  const layerRef = useRef<TrainLayer | null>(null);
  const onSelectRef = useRef(onSelect);
  const selectedRef = useRef(selectedId);
  const stationsRef = useRef(stations);

  const onViewRef = useRef(onView);

  useEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);

  useEffect(() => {
    onViewRef.current = onView;
  }, [onView]);

  // create the map once
  useEffect(() => {
    let cancelled = false;
    let popup: Popup | null = null;
    void import('maplibre-gl').then((ml) => {
      if (cancelled || !container.current) return;
      if (!hasWebGL()) {
        trackMapUnsupported();
        return;
      }
      ml.setWorkerUrl('/maplibre-gl-worker.mjs');
      const map = new ml.Map({
        container: container.current,
        style: STYLE_URL,
        ...(initialZoom ? { center: initialCenterRef.current ?? GB_CENTER, zoom: initialZoom } : { bounds: GB_BOUNDS, fitBoundsOptions: { padding: 30 } }),
        attributionControl: { compact: true },
        dragRotate: false,
        pitchWithRotate: false,
      });
      map.touchZoomRotate.disableRotation();
      if (followRef.current) map.setPadding(sheetPadding());
      map.addControl(new ml.NavigationControl({ showCompass: false }), 'bottom-right');
      mapRef.current = map;
      // debug and end to end tests: the map, to project a train to the pixel its marker is drawn at
      try {
        if (localStorage.getItem('gbttDebug') === '1') (window as unknown as { gbttMap?: MlMap }).gbttMap = map;
      } catch {
        /* storage blocked */
      }
      const reportView = (e?: { originalEvent?: unknown }) => {
        const b = map.getBounds();
        onViewRef.current?.({ zoom: map.getZoom(), west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() });
        // only a user pan or zoom, and only once per visit
        if (e?.originalEvent) trackMapInteract(map.getZoom());
      };
      map.on('load', reportView);
      map.on('moveend', reportView);
      let fellBack = false;
      map.on('error', (e) => {
        // basemap unreachable (offline, blocked): keep working on a plain background
        if (!readyRef.current && !fellBack && /style|fetch|load/i.test(String(e.error?.message ?? ''))) {
          fellBack = true;
          map.setStyle(FALLBACK_STYLE);
        }
      });
      map.on('style.load', () => {
        const glyphs = Boolean(map.getStyle().glyphs);
        // OSM rail lines from the offline geometry build (npm run geometry); set NEXT_PUBLIC_RAIL_LINES=1 once built
        if (process.env.NEXT_PUBLIC_RAIL_LINES === '1')
          void fetch('/geo/rail-lines.geojson')
          .then((r) => (r.ok ? r.json() : null))
          .then((lines: FeatureCollection | null) => {
            if (!lines || map.getSource('rail-lines')) return;
            map.addSource('rail-lines', { type: 'geojson', data: lines });
            map.addLayer(
              { id: 'rail-lines', type: 'line', source: 'rail-lines', paint: { 'line-color': '#5b6b8c', 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.6, 10, 2] } },
              'stations',
            );
          })
          .catch(() => undefined);
        map.addSource('stations', { type: 'geojson', data: stationsGeo(stationsRef.current) });
        map.addLayer({
          id: 'stations',
          type: 'circle',
          source: 'stations',
          paint: {
            // quiet rings, so stations never read as trains
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 1.2, 10, 3, 14, 4],
            'circle-color': '#0d1220',
            'circle-stroke-color': '#6b7790',
            'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 5, 0.8, 10, 1.4],
          },
        });
        if (glyphs)
          map.addLayer({
            id: 'station-labels',
            type: 'symbol',
            source: 'stations',
            minzoom: 9,
            layout: { 'text-field': ['get', 'name'], 'text-size': 11, 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-font': ['Noto Sans Regular'] },
            paint: { 'text-color': '#aab3c2', 'text-halo-color': '#0d1220', 'text-halo-width': 1.2 },
          });
        readyRef.current = true;
        // the container may have changed size while the style loaded (sheet mounting)
        map.resize();
      });
      // phones: keep the attribution collapsed to its (i) button (MapLibre re-expands it
      // on load/resize); the footer carries the OpenStreetMap credit, the button shows the rest
      const collapseAttribution = () => {
        if (window.innerWidth < 768) container.current?.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
      };
      map.once('idle', collapseAttribution);
      map.on('resize', () => setTimeout(collapseAttribution, 0));

      const layer = new TrainLayer(map);
      layer.setTrains(trainsRef.current);
      layer.setSelected(selectedRef.current ?? null);
      layerRef.current = layer;
      // headcodes are drawn on a canvas MapLibre's label collision cannot see: tell the layer where station names are
      map.on('idle', () => {
        const names = map.getLayer('station-labels') ? map.queryRenderedFeatures({ layers: ['station-labels'] }) : [];
        layer.setLabelObstacles(
          names.map((f) => {
            const [lon, lat] = (f.geometry as Point).coordinates as [number, number];
            return { lon, lat, text: String(f.properties.name ?? '') };
          }),
        );
      });
      const pick = (x: number, y: number, r: number) => layer.pick(x, y, r);
      map.on('click', (e) => onSelectRef.current?.(pick(e.point.x, e.point.y, TAP_RADIUS)));

      if (window.matchMedia('(hover: hover)').matches) {
        popup = new ml.Popup({ closeButton: false, closeOnClick: false, offset: 16, className: 'train-popup' });
        map.on('mousemove', (e) => {
          const id = pick(e.point.x, e.point.y, 10);
          const t = id ? trainsRef.current.find((x) => x.serviceId === id) : undefined;
          map.getCanvas().style.cursor = t ? 'pointer' : '';
          if (!t) {
            popup?.remove();
            return;
          }
          const p = layer.poseOf(t.serviceId) ?? t;
          popup!.setLngLat([p.lon, p.lat]).setDOMContent(popupContent(t)).addTo(map);
        });
        map.on('mouseout', () => popup?.remove());
      }
    });
    return () => {
      cancelled = true;
      layerRef.current?.destroy();
      layerRef.current = null;
      popup?.remove();
      mapRef.current?.remove();
      mapRef.current = null;
      readyRef.current = false;
    };
  }, [initialZoom]);

  // stations
  useEffect(() => {
    stationsRef.current = stations;
    const src = mapRef.current?.getSource('stations') as GeoJSONSource | undefined;
    src?.setData(stationsGeo(stations));
  }, [stations]);

  // trains: the layer plans each marker's motion to its new report (lib/motion.ts)
  useEffect(() => {
    trainsRef.current = trains;
    layerRef.current?.setTrains(trains);
  }, [trains]);

  // selection highlight; bring a newly selected train into view (clear of the
  // card: bottom sheet on phones, side panel on desktop); follow in share view
  const lastCentred = useRef<string | null>(null);
  useEffect(() => {
    selectedRef.current = selectedId;
    const map = mapRef.current;
    layerRef.current?.setSelected(selectedId ?? null);
    if (!map || !selectedId) return;
    const t = trains.find((x) => x.serviceId === selectedId);
    if (!t) return;
    if (!follow && lastCentred.current === selectedId) return;
    const first = lastCentred.current !== selectedId;
    lastCentred.current = selectedId;
    const camera = { center: [t.lon, t.lat] as [number, number], zoom: Math.max(map.getZoom(), follow ? 10 : 8), padding: sheetPadding() };
    // follow mode: jump on first sight (no animation competing with the first render), ease afterwards
    if (follow && first) map.jumpTo(camera);
    else map.easeTo({ ...camera, duration: 800 });
  }, [selectedId, follow, trains]);

  return <div ref={container} className="map" role="region" aria-label="Map of trains" />;
}

/** Camera padding that keeps a focused train clear of the card (bottom sheet on phones, side panel on desktop). */
function sheetPadding() {
  const phone = window.innerWidth < 768;
  return phone
    ? { top: 100, bottom: Math.round(window.innerHeight * 0.55), left: 20, right: 20 }
    : { top: 80, bottom: 60, left: 20, right: 430 };
}

function stationsGeo(stations: StationInfo[]): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: stationsByCrs(stations).map((s) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
      properties: { name: s.name, crs: s.crs ?? '' },
    })),
  };
}
