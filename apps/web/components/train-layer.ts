/**
 * Train markers drawn on a canvas above the MapLibre map. Positions move every
 * frame (lib/motion.ts), which a GeoJSON source cannot keep up with: re-setting
 * 1,600 features per frame ran at 33 fps on a 4x-throttled phone, the canvas at 53+.
 * What each marker looks like at each zoom is in lib/marker-look.ts.
 */
import type { Map as MlMap } from 'maplibre-gl';
import type { LatLon, TrainView } from '@gbtt/shared';
import { motionPace, planMotion, poseAt, redrawIntervalMs, sameReport, trackAt, type Motion, type PathLookup, type PathsInto, type Pose } from '@/lib/motion';
import { decodePolyline, pathKey, pointOnTrack, PATH_SHARD_ZOOM } from '@/lib/track';
import {
  CARS,
  carLength,
  dotRadius,
  INK,
  KIND_STYLE,
  LAYER,
  levelWeights,
  markerKind,
  PULSE_MS,
  pulseRing,
  trailLength,
  type MarkerKind,
} from '@/lib/marker-look';

const PATHS_URL = '/geo/paths';
/** below this zoom a curve between timing points is a pixel or two, so no paths are fetched */
const PATHS_MIN_ZOOM = 9;
const LABEL_FONT = '600 11px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const SPRITE_R = 6;
const SPRITE_SCALE = 4;
const TRAIL_STEPS = 8;

interface Entry {
  train: TrainView;
  kind: MarkerKind;
  motion: Motion;
  pose: Pose;
  x: number;
  y: number;
  /** when a new live report arrived, for the pulse */
  reportAt: number;
}

interface Sprites {
  dot: HTMLCanvasElement;
  tick: HTMLCanvasElement;
  glow: HTMLCanvasElement | null;
}

function canvas(size: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  return [c, c.getContext('2d')!];
}

/** Dot and heading tick for one kind, drawn large once and scaled down per frame. */
function sprites(kind: MarkerKind): Sprites {
  const st = KIND_STYLE[kind];
  const size = SPRITE_R * 2 * 5 * SPRITE_SCALE;
  const mid = size / 2;
  let glow: HTMLCanvasElement | null = null;
  if (st.glow) {
    const [c, h] = canvas(size);
    h.translate(mid, mid);
    h.scale(SPRITE_SCALE, SPRITE_SCALE);
    const halo = h.createRadialGradient(0, 0, SPRITE_R * 0.6, 0, 0, SPRITE_R * 3.2);
    halo.addColorStop(0, 'rgba(70, 232, 166, 0.42)');
    halo.addColorStop(1, 'rgba(70, 232, 166, 0)');
    h.fillStyle = halo;
    h.fillRect(-SPRITE_R * 4, -SPRITE_R * 4, SPRITE_R * 8, SPRITE_R * 8);
    glow = c;
  }
  const [dot, g] = canvas(size);
  g.translate(mid, mid);
  g.scale(SPRITE_SCALE, SPRITE_SCALE);
  g.beginPath();
  g.arc(0, 0, SPRITE_R, 0, 2 * Math.PI);
  g.fillStyle = st.fill;
  g.fill();
  g.lineWidth = kind === 'live' ? 1.6 : 2.4;
  g.strokeStyle = kind === 'live' ? INK : st.colour;
  g.setLineDash(st.dash.map((d) => d * 1.5));
  g.stroke();

  const [tick, t] = canvas(size);
  t.translate(mid, mid);
  t.scale(SPRITE_SCALE, SPRITE_SCALE);
  t.beginPath();
  t.moveTo(0, -SPRITE_R * 2.15);
  t.lineTo(SPRITE_R * 0.62, -SPRITE_R * 1.22);
  t.lineTo(-SPRITE_R * 0.62, -SPRITE_R * 1.22);
  t.closePath();
  t.fillStyle = st.colour;
  t.fill();
  return { dot, tick, glow };
}

export class TrainLayer {
  private readonly map: MlMap;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly sprites: Record<MarkerKind, Sprites>;
  private readonly entries = new Map<string, Entry>();
  private readonly paths = new Map<string, LatLon[]>();
  private readonly shards = new Set<string>();
  private available: Set<string> | null = null;
  private selected: string | null = null;
  private obstacles: ReadonlyArray<{ lon: number; lat: number; text: string }> = [];
  private readonly textWidths = new Map<string, number>();
  private dirty = true;
  private lastDraw = 0;
  private frame = 0;
  private readonly reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  private readonly pathsInto = new Map<string, LatLon[][]>();
  private readonly lookup: PathLookup = (from, to) => this.paths.get(pathKey(from, to));
  private readonly into: PathsInto = (to) => this.pathsInto.get(to) ?? [];

  constructor(map: MlMap) {
    this.map = map;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'train-layer';
    Object.assign(this.canvas.style, { position: 'absolute', left: '0', top: '0', pointerEvents: 'none' });
    map.getCanvasContainer().appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d')!;
    this.sprites = { live: sprites('live'), estimated: sprites('estimated'), stale: sprites('stale') };
    this.resize();
    map.on('resize', this.resize);
    map.on('move', this.markDirty);
    map.on('moveend', this.loadPaths);
    void fetch(`${PATHS_URL}/index.json`)
      .then((r) => (r.ok ? (r.json() as Promise<string[]>) : []))
      .then((files) => {
        this.available = new Set(files);
        this.loadPaths();
      })
      .catch(() => undefined);
    this.frame = requestAnimationFrame(this.tick);
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.map.off('resize', this.resize);
    this.map.off('move', this.markDirty);
    this.map.off('moveend', this.loadPaths);
    this.canvas.remove();
  }

  setTrains(trains: readonly TrainView[]) {
    const now = Date.now();
    const seen = new Set<string>();
    for (const t of trains) {
      seen.add(t.serviceId);
      const e = this.entries.get(t.serviceId);
      if (e && sameReport(e.train, t)) {
        e.train = t;
        e.kind = markerKind(t);
        continue;
      }
      const motion = planMotion(e?.pose, e?.train, t, this.lookup, now, this.reduceMotion.matches, this.into);
      const kind = markerKind(t);
      if (e) {
        if (kind === 'live' && t.observedAt > e.train.observedAt) e.reportAt = now;
        Object.assign(e, { train: t, kind, motion });
      } else this.entries.set(t.serviceId, { train: t, kind, motion, pose: poseAt(motion, now), x: NaN, y: NaN, reportAt: 0 });
    }
    for (const id of this.entries.keys()) if (!seen.has(id)) this.entries.delete(id);
    this.dirty = true;
  }

  setSelected(id: string | null) {
    this.selected = id;
    this.dirty = true;
  }

  /** Station names MapLibre has placed (11 px, under their dot): headcodes are not drawn over them. */
  setLabelObstacles(names: ReadonlyArray<{ lon: number; lat: number; text: string }>) {
    this.obstacles = names;
    this.dirty = true;
  }

  /** Where the marker is drawn now (for popups). */
  poseOf(id: string): Pose | undefined {
    return this.entries.get(id)?.pose;
  }

  /** The train drawn nearest to a screen point, within r CSS px. */
  pick(x: number, y: number, r: number): string | null {
    let best: string | null = null;
    let bestD = r;
    for (const [id, e] of this.entries) {
      const d = Math.hypot(e.x - x, e.y - y);
      if (d <= bestD) {
        best = id;
        bestD = d;
      }
    }
    return best;
  }

  private markDirty = () => {
    this.dirty = true;
  };

  private resize = () => {
    const el = this.map.getCanvas();
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(el.clientWidth * dpr);
    this.canvas.height = Math.round(el.clientHeight * dpr);
    this.canvas.style.width = `${el.clientWidth}px`;
    this.canvas.style.height = `${el.clientHeight}px`;
    this.dirty = true;
  };

  /** Fetch the path shards for the view plus a ring around it. */
  private loadPaths = () => {
    if (!this.available || this.map.getZoom() < PATHS_MIN_ZOOM) return;
    const b = this.map.getBounds();
    const n = 2 ** PATH_SHARD_ZOOM;
    const tx = (lon: number) => Math.floor(((lon + 180) / 360) * n);
    const ty = (lat: number) => {
      const r = (lat * Math.PI) / 180;
      return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
    };
    for (let x = tx(b.getWest()) - 1; x <= tx(b.getEast()) + 1; x++)
      for (let y = ty(b.getNorth()) - 1; y <= ty(b.getSouth()) + 1; y++) {
        const file = `z${PATH_SHARD_ZOOM}-${x}-${y}.json`;
        if (this.shards.has(file) || !this.available.has(file)) continue;
        this.shards.add(file);
        void fetch(`${PATHS_URL}/${file}`)
          .then((r) => (r.ok ? (r.json() as Promise<Record<string, string>>) : ({} as Record<string, string>)))
          .then((shard) => {
            for (const [k, line] of Object.entries(shard)) {
              const pts = decodePolyline(line);
              this.paths.set(k, pts);
              const to = k.slice(k.indexOf('|') + 1);
              let list = this.pathsInto.get(to);
              if (!list) this.pathsInto.set(to, (list = []));
              list.push(pts);
            }
            this.placeOnNewTracks();
          })
          .catch(() => this.shards.delete(file));
      }
  };

  /** Trains drawn before their track arrived: put them on it, so trails and cars follow the line. */
  private placeOnNewTracks() {
    const now = Date.now();
    for (const e of this.entries.values()) {
      if (trackAt(e.motion, now) || motionPace(e.motion, now) !== 'still') continue;
      const m = planMotion(undefined, undefined, e.train, this.lookup, now, this.reduceMotion.matches, this.into);
      if (trackAt(m, now)) e.motion = m;
    }
    this.dirty = true;
  }

  private tick = () => {
    this.frame = requestAnimationFrame(this.tick);
    const now = Date.now();
    let pace: 'frame' | 'slow' | 'still' = 'still';
    for (const e of this.entries.values()) {
      const p = now - e.reportAt < PULSE_MS && !this.reduceMotion.matches ? 'frame' : motionPace(e.motion, now);
      if (p === 'frame') {
        pace = 'frame';
        break;
      }
      if (p === 'slow') pace = 'slow';
    }
    const due = pace === 'frame' || (pace === 'slow' && now - this.lastDraw >= redrawIntervalMs(this.map.getZoom(), this.map.getCenter().lat));
    if (!this.dirty && !due) return;
    this.dirty = false;
    this.lastDraw = now;
    this.draw(now);
  };

  private draw(now: number) {
    const g = this.ctx;
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.width / dpr, h = this.canvas.height / dpr;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const z = this.map.getZoom();
    const lv = levelWeights(z);
    const mpp = (40_075_016.686 * Math.cos((this.map.getCenter().lat * Math.PI) / 180)) / (512 * 2 ** z);
    const r = dotRadius(z);
    const margin = Math.max(40, CARS * carLength(mpp));
    const visible: Entry[] = [];
    for (const e of this.entries.values()) {
      e.pose = poseAt(e.motion, now);
      const p = this.map.project([e.pose.lon, e.pose.lat]);
      e.x = p.x;
      e.y = p.y;
      if (p.x >= -margin && p.y >= -margin && p.x <= w + margin && p.y <= h + margin) visible.push(e);
    }
    visible.sort((a, b) => LAYER[a.kind] - LAYER[b.kind]);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);

    const sel = this.selected ? this.entries.get(this.selected) : undefined;
    if (sel && Number.isFinite(sel.x)) {
      g.beginPath();
      g.arc(sel.x, sel.y, 15 + 6 * lv.train, 0, 2 * Math.PI);
      g.fillStyle = 'rgba(255,255,255,0.10)';
      g.fill();
      g.lineWidth = 2;
      g.strokeStyle = '#ffffff';
      g.stroke();
    }

    /** points behind the head along its track, or straight back along its heading */
    const behind = (e: Entry, px: readonly number[]): Array<{ x: number; y: number }> | null => {
      const at = trackAt(e.motion, now);
      if (!at) return null;
      return px.map((d) => {
        const q = pointOnTrack(at.track, at.s - d * mpp);
        return this.map.project([q.lon, q.lat]);
      });
    };

    if (lv.trail > 0.01) for (const e of visible) this.drawTrail(e, lv.trail, behind, z);
    if (lv.dot > 0.01) for (const e of visible) this.drawDot(e, lv, r, dpr);
    if (lv.train > 0.01) for (const e of visible) this.drawTrain(e, lv.train, mpp, z, behind);
    if (!this.reduceMotion.matches)
      for (const e of visible) {
        const ring = e.kind === 'live' ? pulseRing(now - e.reportAt, lv.train > 0.5 ? 8 : r, false) : null;
        if (!ring) continue;
        g.beginPath();
        g.arc(e.x, e.y, ring.radius, 0, 2 * Math.PI);
        g.lineWidth = 1.5;
        g.strokeStyle = `rgba(70, 232, 166, ${ring.alpha})`;
        g.stroke();
      }
    if (lv.label > 0.01) this.drawLabels(visible, lv.label);
    g.globalAlpha = 1;
  }

  private drawTrail(e: Entry, weight: number, behind: (e: Entry, px: readonly number[]) => Array<{ x: number; y: number }> | null, z: number) {
    const st = KIND_STYLE[e.kind];
    if (st.trail === 'none') return;
    const len = trailLength(z);
    const pts = behind(e, Array.from({ length: TRAIL_STEPS + 1 }, (_, i) => (i * len) / TRAIL_STEPS));
    if (!pts) return;
    const g = this.ctx;
    const tail = pts.at(-1)!;
    const grad = g.createLinearGradient(e.x, e.y, tail.x, tail.y);
    const rgb = e.kind === 'live' ? '70, 232, 166' : '255, 181, 71';
    grad.addColorStop(0, `rgba(${rgb}, 0.9)`);
    grad.addColorStop(1, `rgba(${rgb}, 0)`);
    g.globalAlpha = weight;
    g.beginPath();
    g.moveTo(e.x, e.y);
    for (const p of pts.slice(1)) g.lineTo(p.x, p.y);
    g.strokeStyle = grad;
    g.lineWidth = e.kind === 'live' ? 3 : 2.4;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.setLineDash(st.trail === 'dotted' ? [1.5, 3] : []);
    g.stroke();
    g.setLineDash([]);
  }

  private drawDot(e: Entry, lv: ReturnType<typeof levelWeights>, r: number, dpr: number) {
    const g = this.ctx;
    const sp = this.sprites[e.kind];
    const size = (r / SPRITE_R) * (sp.dot.width / SPRITE_SCALE);
    const rad = (e.pose.bearing * Math.PI) / 180;
    const cos = Math.cos(rad) * dpr, sin = Math.sin(rad) * dpr;
    g.setTransform(cos, sin, -sin, cos, e.x * dpr, e.y * dpr);
    if (sp.glow && lv.glow > 0.01) {
      g.globalAlpha = lv.dot * lv.glow;
      g.drawImage(sp.glow, -size / 2, -size / 2, size, size);
    }
    g.globalAlpha = lv.dot * KIND_STYLE[e.kind].opacity;
    g.drawImage(sp.dot, -size / 2, -size / 2, size, size);
    if (lv.tick > 0.01) {
      g.globalAlpha = lv.tick * lv.dot * KIND_STYLE[e.kind].opacity;
      g.drawImage(sp.tick, -size / 2, -size / 2, size, size);
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /** A short train of cars laid along the track behind the head, so it bends with the line. */
  private drawTrain(e: Entry, weight: number, mpp: number, z: number, behind: (e: Entry, px: readonly number[]) => Array<{ x: number; y: number }> | null) {
    const g = this.ctx;
    const st = KIND_STYLE[e.kind];
    const car = carLength(mpp);
    const gap = 1.6;
    const width = z < 13 ? 7.5 : z < 14.5 ? 8.5 : 10;
    const marks: number[] = [];
    for (let i = 0; i < CARS; i++) marks.push(i * (car + gap), i * (car + gap) + car);
    let pts = behind(e, marks);
    if (!pts) {
      const rad = (e.pose.bearing * Math.PI) / 180;
      pts = marks.map((d) => ({ x: e.x - Math.sin(rad) * d, y: e.y + Math.cos(rad) * d }));
    }
    g.globalAlpha = weight * st.opacity;
    g.lineJoin = 'round';
    for (let i = CARS - 1; i >= 0; i--) {
      const a = pts[2 * i]!, b = pts[2 * i + 1]!;
      const len = Math.hypot(a.x - b.x, a.y - b.y) || car;
      g.save();
      g.translate((a.x + b.x) / 2, (a.y + b.y) / 2);
      g.rotate(Math.atan2(a.x - b.x, b.y - a.y));
      g.beginPath();
      const hw = width / 2, hl = len / 2;
      if (i === 0) {
        g.moveTo(-hw, hl);
        g.lineTo(-hw, -hl + hw);
        g.quadraticCurveTo(-hw, -hl, 0, -hl - 1);
        g.quadraticCurveTo(hw, -hl, hw, -hl + hw);
        g.lineTo(hw, hl);
        g.closePath();
      } else g.roundRect(-hw, -hl, width, len, 1.5);
      g.fillStyle = st.fill;
      g.fill();
      g.lineWidth = e.kind === 'live' ? 1.2 : 1.6;
      g.strokeStyle = e.kind === 'live' ? INK : st.colour;
      g.setLineDash(st.dash);
      g.stroke();
      g.setLineDash([]);
      if (i === 0) {
        // cab windscreen: shows the direction of travel at any colour
        g.fillStyle = e.kind === 'live' ? INK : st.colour;
        g.fillRect(-hw + 1.5, -hl + hw * 0.7, width - 3, 1.6);
      }
      g.restore();
    }
  }

  /** Headcode plates beside each train, on whichever side is clear of station names and other plates; freshest placed first. */
  private drawLabels(visible: Entry[], weight: number) {
    const g = this.ctx;
    g.font = LABEL_FONT;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const placed: Array<[number, number, number, number]> = [];
    for (const o of this.obstacles) {
      const p = this.map.project([o.lon, o.lat]);
      let tw = this.textWidths.get(o.text);
      if (tw === undefined) this.textWidths.set(o.text, (tw = g.measureText(o.text).width));
      placed.push([p.x - tw / 2 - 2, p.y - 5, p.x + tw / 2 + 2, p.y + 28]);
    }
    const free = (x0: number, y0: number, x1: number, y1: number) => !placed.some(([a, b, c, d]) => x0 < c && x1 > a && y0 < d && y1 > b);
    for (let i = visible.length - 1; i >= 0; i--) {
      const e = visible[i]!;
      const st = KIND_STYLE[e.kind];
      const text = e.train.headcode;
      const tw = g.measureText(text).width;
      const pw = tw + 10, ph = 17;
      const rad = (e.pose.bearing * Math.PI) / 180;
      const nx = Math.cos(rad), ny = Math.sin(rad);
      let spot: [number, number] | null = null;
      for (const side of [1, -1]) {
        const cx = e.x + side * nx * (pw / 2 + 10), cy = e.y + side * ny * (ph / 2 + 10);
        if (free(cx - pw / 2, cy - ph / 2, cx + pw / 2, cy + ph / 2)) {
          spot = [cx, cy];
          break;
        }
      }
      if (!spot) continue;
      const [cx, cy] = spot;
      placed.push([cx - pw / 2, cy - ph / 2, cx + pw / 2, cy + ph / 2]);
      g.globalAlpha = weight * st.opacity;
      g.beginPath();
      g.roundRect(cx - pw / 2, cy - ph / 2, pw, ph, 4);
      g.fillStyle = 'rgba(11, 17, 32, 0.92)';
      g.fill();
      g.lineWidth = 1;
      g.strokeStyle = st.colour;
      g.setLineDash(e.kind === 'live' ? [] : e.kind === 'estimated' ? [2, 2] : [1, 2]);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = '#eef2f8';
      g.fillText(text, cx, cy + 0.5);
    }
  }
}
