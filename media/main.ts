import { hierarchy, pack, HierarchyCircularNode } from 'd3-hierarchy';
import { zoom as d3zoom, zoomIdentity, ZoomTransform } from 'd3-zoom';
import { select } from 'd3-selection';
import type { AtlasData, Region } from '../src/types';
import { LAYERS, EDGE_KINDS } from '../src/types';

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): any; setState(s: unknown): void };
const vscode = acquireVsCodeApi();

// ---------- model ----------
interface Node {
  r: Region; parent: Node | null; kids: Node[]; depth: number;
  x0: number; y0: number; x1: number; y1: number; hdr: number;
  lo: number; hi: number; nsym: number; cand: number; unu: number; cov: number; cyc: number; nfiles: number; maxdeg: number;
}
type Overlay = 'none' | 'impact' | 'coverage' | 'unused' | 'cycles' | 'hubs';
interface Settings { layerColors: Record<string, string>; maxArcs: number; sizeMetric?: string }

const W = 1600, H = 1000;
const EXPAND_PX = 460;       // a region shows its children once its smaller side reaches this size
const MIN_PX = 2.5;          // regions smaller than this are not drawn
const DEFAULT_COLORS: Record<string, string> = {
  controller: '#E69F00', service: '#56B4E9', module: '#009E73', model: '#CC79A7',
  dto: '#F0E442', component: '#0072B2', screen: '#D55E00', other: '#8a8f98',
};

let data: AtlasData;
let settings: Settings = { layerColors: {}, maxArcs: 50 };
let root: Node;
const byKey = new Map<string, Node>();
let symNode: Node[] = [];
let fileNode: Node[] = [];
let order: number[] = [];
let pos: Int32Array;
let outAdj: number[][] = [], inAdj: number[][] = [];
let unusedSet = new Set<number>(), coveredSet = new Set<number>(), cycFiles = new Set<number>(), hubSet = new Set<number>();
let maxDeg = 1;
let totalWeight = 1;

let transform: ZoomTransform = zoomIdentity;
let overlay: Overlay = 'none';
let depsMode = false;
let selected: Node | null = null;
let hover: Node | null = null;
const layerOff = new Set<number>();
let impactSet = new Set<number>();
let impactCount = new Map<Node, number>();
/** Focus mode: node of the selection's own level -> links from the selection (0..2); null when nothing is focused. */
let focusDist: Map<Node, number> | null = null;
let focusEdges: [Node, Node][] = [];
/** The layer below: direct children of the selection. */
let focusKids: Node[] = [];
const levelAdjCache = new Map<number, { out: Map<Node, Set<Node>>; any: Map<Node, Set<Node>> }>();

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>('map');
const ctx = canvas.getContext('2d')!;
const mini = $<HTMLCanvasElement>('mini');
let vw = 800, vh = 600, dpr = 1;

// ---------- theme ----------
interface Theme { dark: boolean; bg: string; fg: [number, number, number]; sel: string }
const LAYER_DEFAULTS: Record<string, string> = {};
function parseColor(s: string, fb: [number, number, number]): [number, number, number] {
  s = s.trim();
  let m = /^#([0-9a-f]{6})$/i.exec(s);
  if (m) return [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)];
  m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) return [...m[1]].map((c) => parseInt(c + c, 16)) as [number, number, number];
  const r = /rgba?\((\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(s);
  return r ? [+r[1], +r[2], +r[3]] : fb;
}
function readTheme(): Theme {
  const cs = getComputedStyle(document.body);
  const dark = !document.body.classList.contains('vscode-light');
  const v = (name: string, fb: string) => cs.getPropertyValue(name).trim() || fb;
  // layers use the theme's own chart colours, so the map follows the editor theme
  const charts = ['charts-orange', 'charts-blue', 'charts-green', 'charts-purple', 'charts-yellow', 'charts-red'].map((n) => v('--vscode-' + n, ''));
  LAYERS.forEach((l, i) => {
    const c = charts[i];
    LAYER_DEFAULTS[l] = c ? c : DEFAULT_COLORS[l];
  });
  LAYER_DEFAULTS.other = v('--vscode-descriptionForeground', DEFAULT_COLORS.other);
  return {
    dark, bg: v('--vscode-editor-background', dark ? '#1e1e1e' : '#ffffff'),
    fg: parseColor(v('--vscode-foreground', ''), dark ? [204, 204, 204] : [60, 60, 60]),
    sel: v('--vscode-focusBorder', '#007fd4'),
  };
}
let theme = readTheme();
const rgba = (c: [number, number, number], a: number) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
const hexRgb = (h: string) => parseColor(h, [138, 143, 152]);
const layerRgb = (l: number) => hexRgb(settings.layerColors[LAYERS[l]] ?? LAYER_DEFAULTS[LAYERS[l]] ?? DEFAULT_COLORS[LAYERS[l]]);
const RED: [number, number, number] = [229, 72, 77], GREEN: [number, number, number] = [48, 164, 108];
const ORANGE: [number, number, number] = [245, 140, 40], PURPLE: [number, number, number] = [150, 100, 230];
const TEAL: [number, number, number] = [45, 190, 190], AMBER: [number, number, number] = [251, 146, 60];

// ---------- build ----------
function build(d: AtlasData): void {
  data = d;
  byKey.clear();
  levelAdjCache.clear();
  symNode = new Array(d.syms.name.length);
  fileNode = new Array(d.files.length);
  order = [];
  const h = hierarchy<Region>(d.tree, (r) => r.c)
    // sqrt: a 5-line function stays a visible star next to a 500-line one
    .sum((r) => (r.c && r.c.length ? 0 : Math.sqrt(r.v)));
  // Circle packing: every region is a body, its children orbit inside it.
  pack<Region>().size([H, H]).padding((n) => Math.max(0.15, 3 * Math.pow(0.5, n.depth)))(h);
  const ox = (W - H) / 2;
  totalWeight = Math.max(1, d.tree.v);

  const conv = (hn: HierarchyCircularNode<Region>, parent: Node | null): Node => {
    const n: Node = {
      r: hn.data, parent, kids: [], depth: hn.depth, x0: ox + hn.x - hn.r, y0: hn.y - hn.r, x1: ox + hn.x + hn.r, y1: hn.y + hn.r, hdr: 0,
      lo: order.length, hi: 0, nsym: 0, cand: 0, unu: 0, cov: 0, cyc: 0, nfiles: 0, maxdeg: 0,
    };
    byKey.set(hn.data.key, n);
    if (hn.data.type === 3 && hn.data.s !== undefined) { symNode[hn.data.s] = n; order.push(hn.data.s); }
    if (hn.data.type === 2 && hn.data.f !== undefined) fileNode[hn.data.f] = n;
    n.kids = (hn.children ?? []).map((c) => conv(c, n));
    n.hi = order.length;
    return n;
  };
  root = conv(h as HierarchyCircularNode<Region>, null);

  pos = new Int32Array(d.syms.name.length).fill(-1);
  order.forEach((s, i) => { pos[s] = i; });
  outAdj = Array.from({ length: d.syms.name.length }, () => []);
  inAdj = Array.from({ length: d.syms.name.length }, () => []);
  for (let i = 0; i < d.edges.length; i += 3) { outAdj[d.edges[i]].push(d.edges[i + 1]); inAdj[d.edges[i + 1]].push(d.edges[i]); }
  unusedSet = new Set(d.unused); coveredSet = new Set(d.covered); hubSet = new Set(d.hubs);
  cycFiles = new Set(d.cycles.flat());
  maxDeg = Math.max(1, ...d.syms.deg);

  const stats = (n: Node): void => {
    n.kids.forEach(stats);
    if (n.r.type === 3 && n.r.s !== undefined) {
      const s = n.r.s, k = d.syms.kind[s];
      n.nsym = 1; n.maxdeg = d.syms.deg[s];
      if ((k === 'function' || k === 'method' || k === 'class') && !d.files[d.syms.file[s]].test) {
        n.cand = 1; n.unu = unusedSet.has(s) ? 1 : 0; n.cov = coveredSet.has(s) ? 1 : 0;
      }
    }
    if (n.r.type === 2 && n.r.f !== undefined) { n.nfiles = 1; n.cyc = cycFiles.has(n.r.f) ? 1 : 0; }
    for (const k of n.kids) {
      n.nsym += k.nsym; n.cand += k.cand; n.unu += k.unu; n.cov += k.cov; n.cyc += k.cyc; n.nfiles += k.nfiles;
      n.maxdeg = Math.max(n.maxdeg, k.maxdeg);
    }
  };
  stats(root);
}

// ---------- geometry ----------
const sx = (x: number) => x * transform.k + transform.x;
const sy = (y: number) => y * transform.k + transform.y;
/** Directories open late (few big regions at first); files and symbols open earlier. */
const expandPx = (n: Node) => (n.r.type === 3 ? 110 : n.r.type === 2 ? 220 : EXPAND_PX);
const expanded = (n: Node) => n.kids.length > 0 && Math.min(n.x1 - n.x0, n.y1 - n.y0) * transform.k >= expandPx(n);
const cx = (n: Node) => sx((n.x0 + n.x1) / 2), cy = (n: Node) => sy((n.y0 + n.y1) / 2);

/** Deepest region drawn at the current zoom that contains `leaf`. */
function visibleRegion(leaf: Node): Node {
  const chain: Node[] = [];
  for (let n: Node | null = leaf; n; n = n.parent) chain.push(n);
  chain.reverse();
  let cur = chain[0];
  for (let i = 1; i < chain.length; i++) { if (!expanded(cur)) break; cur = chain[i]; }
  return cur;
}
const ancestorAtDepth = (n: Node, depth: number): Node => { let c = n; while (c.depth > depth && c.parent) c = c.parent; return c; };
/** Is the world point inside the body (circle) of `n`? */
const inside = (n: Node, wx: number, wy: number) => Math.hypot(wx - (n.x0 + n.x1) / 2, wy - (n.y0 + n.y1) / 2) <= (n.x1 - n.x0) / 2;
const contains = (a: Node, s: number) => pos[s] >= a.lo && pos[s] < a.hi;

// ---------- drawing ops (shared by canvas and SVG export) ----------
type Op =
  | { t: 'o'; x: number; y: number; r: number; fill?: string; stroke?: string; lw?: number; dash?: boolean }
  | { t: 'x'; x: number; y: number; s: string; size: number; fill: string; align?: 'center' | 'left'; bold?: boolean }
  | { t: 'a'; x0: number; y0: number; cx: number; cy: number; x1: number; y1: number; stroke: string; lw: number; label?: string };
let ops: Op[] = [];
let drawnCount = 0;
const measureCache = new Map<string, number>();
function textW(s: string, size: number, bold = false): number {
  const key = (bold ? 'b' : 'n') + s;
  let w = measureCache.get(key);
  if (w === undefined) { ctx.font = `${bold ? '600 ' : ''}10px sans-serif`; w = ctx.measureText(s).width; measureCache.set(key, w); }
  return (w * size) / 10;
}

function symColor(s: number, n: Node): { fill: string; alpha: number } {
  const lc = layerRgb(data.syms.layer[s]);
  const off = layerOff.has(data.syms.layer[s]);
  const dim = off ? 0.12 : 1;
  const T = theme.dark;
  if (focusDist) return { fill: rgba(lc, 0.05), alpha: 1 };
  switch (overlay) {
    case 'unused': return unusedSet.has(s) ? { fill: rgba(RED, 0.92 * dim), alpha: 1 } : { fill: rgba(lc, 0.14 * dim), alpha: 1 };
    case 'coverage': {
      if (!n.cand) return { fill: rgba(lc, 0.12 * dim), alpha: 1 };
      return { fill: rgba(coveredSet.has(s) ? GREEN : RED, 0.8 * dim), alpha: 1 };
    }
    case 'cycles': return cycFiles.has(data.syms.file[s]) ? { fill: rgba(ORANGE, 0.85 * dim), alpha: 1 } : { fill: rgba(lc, 0.12 * dim), alpha: 1 };
    case 'hubs': { const t = Math.sqrt(data.syms.deg[s] / maxDeg); return { fill: rgba(PURPLE, (0.1 + 0.9 * t) * dim), alpha: 1 }; }
    case 'impact': {
      if (selected && contains(selected, s)) return { fill: rgba(TEAL, 0.95), alpha: 1 };
      return impactSet.has(s) ? { fill: rgba(RED, 0.9 * dim), alpha: 1 } : { fill: rgba(lc, 0.12 * dim), alpha: 1 };
    }
    default: return { fill: rgba(lc, (T ? 0.78 : 0.7) * dim), alpha: 1 };
  }
}

function regionFill(n: Node): string {
  const T = theme.dark;
  const t = n.r.type;
  const base = (a: number) => rgba(theme.fg, a);
  if (focusDist) return base(0.008);
  if (overlay !== 'none' && t !== 0) {
    const ratio = (v: number, tot: number) => (tot ? v / tot : 0);
    switch (overlay) {
      case 'unused': return n.cand ? rgba(RED, 0.06 + 0.7 * ratio(n.unu, n.cand)) : base(0.04);
      case 'coverage': return n.cand ? rgba(GREEN, 0.06 + 0.6 * ratio(n.cov, n.cand)) : base(0.04);
      case 'cycles': return n.nfiles ? rgba(ORANGE, 0.05 + 0.7 * ratio(n.cyc, n.nfiles)) : base(0.04);
      case 'hubs': return rgba(PURPLE, 0.05 + 0.6 * Math.sqrt(n.maxdeg / maxDeg));
      case 'impact': return impactCount.has(n) ? rgba(RED, 0.1 + 0.7 * Math.sqrt(Math.min(1, impactCount.get(n)! / Math.max(1, n.nsym)))) : base(0.04);
    }
  }
  if (t === 2) {
    const lc = layerRgb(n.r.l);
    return rgba(lc, (T ? 0.1 : 0.12) * (layerOff.has(n.r.l) ? 0.3 : 1));
  }
  return base(t === 1 ? 0.012 + 0.012 * (n.depth % 3) : 0.012);
}

function drawNode(n: Node): void {
  const x = sx(n.x0), y = sy(n.y0), w = (n.x1 - n.x0) * transform.k, h = (n.y1 - n.y0) * transform.k;
  if (x > vw || y > vh || x + w < 0 || y + h < 0 || w < MIN_PX || h < MIN_PX) return;
  const R = w / 2, mx = x + R, my = y + R;
  const t = n.r.type;
  drawnCount++;
  let fill: string;
  if (t === 3 && n.r.s !== undefined) fill = symColor(n.r.s, n).fill;
  else fill = regionFill(n);
  const isSel = selected === n, isHover = hover === n;
  const leaf = t === 3, dim = !!focusDist;
  const lc = layerRgb(n.r.l);
  ops.push({
    t: 'o', x: mx, y: my, r: R, fill: n.depth === 0 ? undefined : fill, 
    // orbits: files take the colour of their layer, directories stay pale; stars have no ring until hovered
    stroke: isSel ? theme.sel : isHover ? rgba(theme.fg, 0.9) : leaf ? undefined : dim ? rgba(theme.fg, 0.05) : t === 2 ? rgba(lc, 0.38) : rgba(theme.fg, w < 6 ? 0.05 : 0.14),
    lw: isSel ? 2.5 : isHover ? 1.5 : 0.8, dash: t === 1,
  });
  const open = expanded(n);
  if (open) {
    // name above the orbit, only when it fits
    const size = Math.min(15, Math.max(9, w * 0.05));
    const label = n.r.name;
    if (!dim && w >= 120 && textW(label, size, true) <= w * 0.9) ops.push({ t: 'x', x: mx, y: y - size * 0.8, s: label, size, fill: rgba(theme.fg, 0.9), bold: true });
    for (const k of n.kids) drawNode(k);
    return;
  }
  // collapsed body: centered label when it fits
  const size = Math.min(14, h * 0.3, w * 0.22);
  if (!dim && size >= 7.5) {
    const label = n.r.name;
    const lw = textW(label, size);
    if (lw <= w * 0.82) {
      ops.push({ t: 'x', x: x + w / 2, y: y + h / 2 - (t === 3 && h > 46 && n.r.s !== undefined ? size * 0.6 : 0), s: label, size, fill: rgba(theme.fg, 0.95), align: 'center' });
      if (t === 3 && n.r.s !== undefined && h > 46) {
        const sig = data.syms.sig[n.r.s];
        const ss = Math.min(11, size * 0.8);
        if (sig && textW(sig, ss) <= w * 0.75) ops.push({ t: 'x', x: x + w / 2, y: y + h / 2 + size * 0.8, s: sig, size: ss, fill: rgba(theme.fg, 0.65), align: 'center' });
      }
    }
  }
}

// ---------- edges / arcs ----------
interface Arc { a: Node; b: Node; n: number; color: string; label: boolean }
let arcCache: { key: string; arcs: Arc[]; at: number } | null = null;

function focusNode(): Node | null {
  const f = hover ?? selected;
  return f ? visibleRegion(f) : null;   // arcs leave from the region actually drawn
}

function computeArcs(): Arc[] {
  const f = focusNode();
  const maxArcs = settings.maxArcs;
  const cacheKey = `${f?.r.key}|${depsMode}|${transform.k.toFixed(3)}|${transform.x.toFixed(0)}|${transform.y.toFixed(0)}`;
  if (arcCache && arcCache.key === cacheKey) return arcCache.arcs;
  const arcs: Arc[] = [];
  const map = (leaf: Node) => (depsMode && f ? ancestorAtDepth(leaf, f.depth) : visibleRegion(leaf));
  if (f) {
    if (depsMode && f.depth === 0) return [];
    const outM = new Map<Node, number>(), inM = new Map<Node, number>();
    for (let p = f.lo; p < f.hi; p++) {
      const s = order[p];
      for (const t of outAdj[s]) if (!contains(f, t)) { const r = map(symNode[t]); if (r !== f) outM.set(r, (outM.get(r) ?? 0) + 1); }
      for (const t of inAdj[s]) if (!contains(f, t)) { const r = map(symNode[t]); if (r !== f) inM.set(r, (inM.get(r) ?? 0) + 1); }
    }
    const col = (c: [number, number, number]) => rgba(c, depsMode ? 0.75 : 0.7);
    for (const [r, n] of outM) arcs.push({ a: f, b: r, n, color: col(depsMode ? PURPLE : AMBER), label: depsMode });
    for (const [r, n] of inM) arcs.push({ a: r, b: f, n, color: col(depsMode ? PURPLE : TEAL), label: depsMode });
  } else if (depsMode) {
    const m = new Map<string, Arc>();
    for (let i = 0; i < data.fileEdges.length; i += 3) {
      const a = fileNode[data.fileEdges[i]], b = fileNode[data.fileEdges[i + 1]];
      if (!a || !b) continue;
      const ra = visibleRegion(a), rb = visibleRegion(b);
      if (ra === rb) continue;
      const key = ra.r.key + '>' + rb.r.key;
      const e = m.get(key);
      if (e) e.n += data.fileEdges[i + 2]; else m.set(key, { a: ra, b: rb, n: data.fileEdges[i + 2], color: rgba(PURPLE, 0.7), label: true });
    }
    arcs.push(...m.values());
  }
  arcs.sort((p, q) => q.n - p.n || (p.a.r.key + p.b.r.key < q.a.r.key + q.b.r.key ? -1 : 1));
  const res = arcs.slice(0, maxArcs);
  arcCache = { key: cacheKey, arcs: res, at: Date.now() };
  return res;
}

function drawArcs(): void {
  if (!depsMode && !focusNode()) return;
  const arcs = computeArcs();
  const maxN = Math.max(1, ...arcs.map((a) => a.n));
  for (const a of arcs) {
    const x0 = cx(a.a), y0 = cy(a.a), x1 = cx(a.b), y1 = cy(a.b);
    const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy) || 1;
    const bend = Math.min(80, len * 0.18);
    const cxm = (x0 + x1) / 2 - (dy / len) * bend, cym = (y0 + y1) / 2 + (dx / len) * bend;
    const lw = depsMode ? 1.5 + 6 * Math.sqrt(a.n / maxN) : 1 + Math.min(2, Math.log2(1 + a.n) * 0.4);
    ops.push({ t: 'a', x0, y0, cx: cxm, cy: cym, x1, y1, stroke: a.color, lw, label: a.label ? String(a.n) : undefined });
    const other = a.a === focusNode() ? a.b : a.a;
    ops.push({ t: 'o', x: cx(other), y: cy(other), r: ((other.x1 - other.x0) * transform.k) / 2 + 2, stroke: a.color, lw: 2 });
  }
}

// ---------- focus: the selection, the layer below it, and its links up to 2 hops on its own level ----------
const HOP_R = [0, 9, 7];   // minimum on-screen radius of linked nodes, whatever the zoom
/** Links between nodes of one depth (symbol edges rolled up to their ancestor at that depth). */
function levelAdj(d: number) {
  let c = levelAdjCache.get(d);
  if (c) return c;
  const out = new Map<Node, Set<Node>>(), any = new Map<Node, Set<Node>>();
  const add = (m: Map<Node, Set<Node>>, a: Node, b: Node) => { let x = m.get(a); if (!x) m.set(a, (x = new Set())); x.add(b); };
  for (let i = 0; i < data.edges.length; i += 3) {
    const a = ancestorAtDepth(symNode[data.edges[i]], d), b = ancestorAtDepth(symNode[data.edges[i + 1]], d);
    if (a === b) continue;
    add(out, a, b); add(any, a, b); add(any, b, a);
  }
  c = { out, any };
  levelAdjCache.set(d, c);
  return c;
}
function computeFocus(): void {
  focusDist = null; focusEdges = []; focusKids = [];
  if (!selected || selected.depth === 0) return;
  const { out, any } = levelAdj(selected.depth);
  const dist = new Map<Node, number>([[selected, 0]]);
  let frontier: Node[] = [selected];
  for (let h = 1; h <= 2; h++) {
    const next: Node[] = [];
    for (const a of frontier) for (const b of any.get(a) ?? []) {
      if (!dist.has(b) && dist.size < 300) { dist.set(b, h); next.push(b); }
    }
    frontier = next;
  }
  for (const a of dist.keys()) for (const b of out.get(a) ?? []) {
    if (dist.has(b)) focusEdges.push([a, b]);
  }
  focusKids = selected.kids.slice(0, 300);
  focusDist = dist;
}
const screenR = (n: Node) => ((n.x1 - n.x0) * transform.k) / 2;
function drawFocus(): void {
  if (!focusDist) return;
  for (const [a, b] of focusEdges) {
    const x0 = cx(a), y0 = cy(a), x1 = cx(b), y1 = cy(b);
    if ((x0 < 0 && x1 < 0) || (y0 < 0 && y1 < 0) || (x0 > vw && x1 > vw) || (y0 > vh && y1 > vh)) continue;
    const far = Math.max(focusDist.get(a)!, focusDist.get(b)!);
    const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy) || 1, bend = Math.min(60, len * 0.12);
    ops.push({ t: 'a', x0, y0, cx: (x0 + x1) / 2 - (dy / len) * bend, cy: (y0 + y1) / 2 + (dx / len) * bend, x1, y1,
      stroke: far <= 1 ? rgba(TEAL, 0.85) : rgba(PURPLE, 0.6), lw: far <= 1 ? 1.8 : 1.2 });
  }
  const byHop = [...focusDist.entries()].sort((p, q) => q[1] - p[1]);   // the selection is drawn last, on top
  for (const [n, d] of byHop) {
    const x = cx(n), y = cy(n);
    const sr = screenR(n), r = d === 0 ? sr : Math.max(sr, HOP_R[d]);
    if (x + r < 0 || y + r < 0 || x - r > vw || y - r > vh) continue;
    const c = layerRgb(n.r.l);
    ops.push({ t: 'o', x, y, r, fill: rgba(c, d === 0 ? 0.1 : 0.6), stroke: d === 0 ? theme.sel : rgba(c, 0.95), lw: d === 0 ? 2 : 1.2 });
    ops.push({ t: 'x', x, y: d === 0 && sr > 30 ? y - sr - 9 : y + r + 9, s: n.r.name, size: d === 0 ? 12 : 10.5, fill: rgba(theme.fg, d === 2 ? 0.75 : 0.95), bold: d === 0 });
  }
  for (const k of focusKids) {
    const x = cx(k), y = cy(k), r = Math.max(screenR(k), 3);
    if (x + r < 0 || y + r < 0 || x - r > vw || y - r > vh) continue;
    ops.push({ t: 'o', x, y, r, fill: rgba(layerRgb(k.r.l), 0.92), stroke: rgba(theme.fg, 0.5), lw: 0.8 });
    if (r >= 14) ops.push({ t: 'x', x, y, s: k.r.name, size: Math.min(12, r * 0.4), fill: rgba(theme.fg, 0.95) });
  }
}

// ---------- frame ----------
function frame(): void {
  if (!root) return;
  ops = []; drawnCount = 0;
  for (const k of root.kids) drawNode(k);
  if (focusDist) drawFocus(); else drawArcs();
  paint(ctx, ops);
  $('count').textContent = `${drawnCount} regions · ×${transform.k.toFixed(transform.k < 10 ? 2 : 0)}`;
  const per = (totalWeight / (W * H)); // weight per world unit²
  const lines = Math.round(((100 / transform.k) ** 2) * per);
  $('scale').textContent = `□ 100px ≈ ${lines.toLocaleString()} ${settings.sizeMetric === 'symbols' ? 'symbols' : 'lines'}`;
  drawMini();
  updateCrumbs();
}
let raf = 0;
function schedule(): void { if (!raf) raf = requestAnimationFrame(() => { raf = 0; frame(); }); }

function paint(c: CanvasRenderingContext2D, list: Op[]): void {
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.fillStyle = theme.bg; c.fillRect(0, 0, vw, vh);
  c.textBaseline = 'middle';
  for (const o of list) {
    if (o.t === 'o') {
      c.beginPath(); c.arc(o.x, o.y, Math.max(0.1, o.r), 0, Math.PI * 2);
      if (o.fill) {
        c.fillStyle = o.fill; c.fill();
      }
      if (o.stroke) { c.strokeStyle = o.stroke; c.lineWidth = o.lw ?? 1; c.setLineDash(o.dash ? [4, 5] : []); c.stroke(); c.setLineDash([]); }
    } else if (o.t === 'x') {
      c.font = `${o.bold ? '600 ' : ''}${o.size}px sans-serif`; c.fillStyle = o.fill; c.textAlign = o.align === 'left' ? 'left' : 'center';
      c.fillText(o.s, o.x, o.y);
    } else {
      c.strokeStyle = o.stroke; c.lineWidth = o.lw; c.lineCap = 'round';
      c.beginPath(); c.moveTo(o.x0, o.y0); c.quadraticCurveTo(o.cx, o.cy, o.x1, o.y1); c.stroke();
      if (o.label) {
        const mx = (o.x0 + 2 * o.cx + o.x1) / 4, my = (o.y0 + 2 * o.cy + o.y1) / 4;
        c.font = '600 11px sans-serif'; c.textAlign = 'center';
        const tw = c.measureText(o.label).width + 8;
        c.fillStyle = theme.bg; c.fillRect(mx - tw / 2, my - 8, tw, 16);
        c.fillStyle = o.stroke; c.fillText(o.label, mx, my);
      }
    }
  }
}

function toSvg(): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${vw}" height="${vh}" viewBox="0 0 ${vw} ${vh}" font-family="sans-serif">`,
    `<rect width="100%" height="100%" fill="${theme.bg}"/>`];
  for (const o of ops) {
    if (o.t === 'o') {
      parts.push(`<circle cx="${o.x.toFixed(1)}" cy="${o.y.toFixed(1)}" r="${o.r.toFixed(1)}" fill="${o.fill ?? 'none'}" stroke="${o.stroke ?? 'none'}" stroke-width="${o.lw ?? 1}"${o.dash ? ' stroke-dasharray="4 5"' : ''}/>`);
    }
    else if (o.t === 'x') parts.push(`<text x="${o.x.toFixed(1)}" y="${o.y.toFixed(1)}" font-size="${o.size.toFixed(1)}" fill="${o.fill}" text-anchor="${o.align === 'left' ? 'start' : 'middle'}" dominant-baseline="central"${o.bold ? ' font-weight="600"' : ''}>${esc(o.s)}</text>`);
    else {
      parts.push(`<path d="M${o.x0.toFixed(1)},${o.y0.toFixed(1)} Q${o.cx.toFixed(1)},${o.cy.toFixed(1)} ${o.x1.toFixed(1)},${o.y1.toFixed(1)}" fill="none" stroke="${o.stroke}" stroke-width="${o.lw.toFixed(1)}" stroke-linecap="round"/>`);
      if (o.label) parts.push(`<text x="${((o.x0 + 2 * o.cx + o.x1) / 4).toFixed(1)}" y="${((o.y0 + 2 * o.cy + o.y1) / 4).toFixed(1)}" font-size="11" fill="${o.stroke}" text-anchor="middle" dominant-baseline="central">${o.label}</text>`);
    }
  }
  parts.push('</svg>');
  return parts.join('\n');
}

// ---------- minimap ----------
function drawMini(): void {
  const mw = 160, mh = Math.round((160 * H) / W);
  const c = mini.getContext('2d')!;
  mini.style.width = mw + 'px'; mini.style.height = mh + 'px';
  mini.width = mw * dpr; mini.height = mh * dpr;
  c.setTransform((dpr * mw) / W, 0, 0, (dpr * mh) / H, 0, 0);
  c.fillStyle = theme.bg; c.fillRect(0, 0, W, H);
  const draw = (n: Node, lvl: number) => {
    for (const k of n.kids) {
      const r = (k.x1 - k.x0) / 2;
      c.beginPath(); c.arc(k.x0 + r, k.y0 + r, r, 0, Math.PI * 2);
      c.fillStyle = rgba(layerRgb(k.r.l), 0.4); c.fill();
      c.strokeStyle = rgba(theme.fg, 0.35); c.lineWidth = lvl === 0 ? 3 : 1.5; c.stroke();
      if (lvl < 1) draw(k, lvl + 1);
    }
  };
  draw(root, 0);
  c.strokeStyle = theme.sel; c.lineWidth = 6;
  const x = -transform.x / transform.k, y = -transform.y / transform.k;
  c.strokeRect(x, y, vw / transform.k, vh / transform.k);
}

// ---------- breadcrumb ----------
let lastCrumb = '';
function updateCrumbs(): void {
  const wx = (vw / 2 - transform.x) / transform.k, wy = (vh / 2 - transform.y) / transform.k;
  const chain: Node[] = [];
  let n: Node = root;
  for (;;) {
    chain.push(n);
    const k = n.kids.find((c) => inside(c, wx, wy));
    if (!k || (k.x1 - k.x0) * transform.k < vw * 0.45) break;
    n = k;
  }
  const sig = chain.map((c) => c.r.key).join('/');
  if (sig === lastCrumb) return;
  lastCrumb = sig;
  const el = $('crumbs'); el.innerHTML = '';
  chain.forEach((c, i) => {
    const sp = document.createElement('span'); sp.textContent = (i ? ' › ' : '') + c.r.name;
    sp.onclick = () => zoomTo(c);
    el.appendChild(sp);
  });
}

// ---------- zoom ----------
const zoomB = d3zoom<HTMLCanvasElement, unknown>().scaleExtent([0.3, 600]).on('zoom', (ev) => { transform = ev.transform; arcCache = null; schedule(); persist(); });
const TOP_INSET = 52;   // keeps fitted regions clear of the toolbar
function fitTransform(n: Node, pad = 0.8): ZoomTransform {
  const w = n.x1 - n.x0, h = n.y1 - n.y0, availH = vh - TOP_INSET;
  const k = Math.min(600, Math.min((vw * pad) / w, (availH * pad) / h));
  return zoomIdentity.translate(vw / 2 - ((n.x0 + n.x1) / 2) * k, TOP_INSET + availH / 2 - ((n.y0 + n.y1) / 2) * k).scale(k);
}
let anim = 0;
function animateTo(target: ZoomTransform, ms = 650): void {
  cancelAnimationFrame(anim);
  const from = transform, t0 = performance.now();
  const step = (now: number) => {
    const p = Math.min(1, (now - t0) / ms), e = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
    const k = Math.exp(Math.log(from.k) + (Math.log(target.k) - Math.log(from.k)) * e);
    // keep the world point at the screen centre moving linearly
    const c0x = (vw / 2 - from.x) / from.k, c0y = (vh / 2 - from.y) / from.k;
    const c1x = (vw / 2 - target.x) / target.k, c1y = (vh / 2 - target.y) / target.k;
    const wx = c0x + (c1x - c0x) * e, wy = c0y + (c1y - c0y) * e;
    select(canvas).call(zoomB.transform, zoomIdentity.translate(vw / 2 - wx * k, vh / 2 - wy * k).scale(k));
    if (p < 1) anim = requestAnimationFrame(step);
  };
  anim = requestAnimationFrame(step);
}
function zoomTo(n: Node, animate = true): void {
  const t = n.depth === 0 ? fitTransform(root, 0.96) : fitTransform(n, n.r.type === 3 ? 0.55 : 0.85);
  if (animate) animateTo(t); else select(canvas).call(zoomB.transform, t);
}

// ---------- selection / details ----------
function impactOf(set: (s: number) => boolean, from: Node): Set<number> {
  const seen = new Set<number>();
  let frontier: number[] = [];
  for (let p = from.lo; p < from.hi; p++) frontier.push(order[p]);
  for (let d = 0; d < 3; d++) {
    const next: number[] = [];
    for (const s of frontier) for (const c of inAdj[s]) if (!seen.has(c) && !set(c)) { seen.add(c); next.push(c); }
    frontier = next;
  }
  return seen;
}
function recomputeImpact(): void {
  impactSet = new Set(); impactCount = new Map();
  computeFocus();
  if (!selected) return;
  const sel = selected;
  impactSet = impactOf((s) => contains(sel, s), sel);
  for (const s of impactSet) for (let n: Node | null = symNode[s]; n; n = n.parent) impactCount.set(n, (impactCount.get(n) ?? 0) + 1);
}
function select_(n: Node | null): void {
  selected = n; arcCache = null;
  recomputeImpact();
  renderDetails();
  persist();
  schedule();
}
function nodePath(n: Node): string {
  const parts: string[] = [];
  for (let c: Node | null = n; c && c.depth > 0; c = c.parent) if (c.r.type !== 3 || c === n) parts.push(c.r.name);
  return parts.reverse().join(' › ');
}
function openNode(n: Node): void {
  if (n.r.type === 3 && n.r.s !== undefined) {
    const f = data.files[data.syms.file[n.r.s]];
    vscode.postMessage({ type: 'open', root: f.root, path: f.path, line: data.syms.l0[n.r.s] });
  } else if (n.r.type === 2 && n.r.f !== undefined) {
    const f = data.files[n.r.f];
    vscode.postMessage({ type: 'open', root: f.root, path: f.path, line: 1 });
  }
}
function neighborList(n: Node, dir: 'in' | 'out'): number[] {
  const seen = new Set<number>();
  for (let p = n.lo; p < n.hi; p++) for (const t of (dir === 'in' ? inAdj : outAdj)[order[p]]) if (!contains(n, t)) seen.add(t);
  return [...seen].sort((a, b) => data.syms.deg[b] - data.syms.deg[a] || a - b);
}
function li(s: number, cls = ''): HTMLElement {
  const d = document.createElement('div'); d.className = 'li ' + cls;
  d.textContent = `${data.syms.name[s]}  ·  ${data.files[data.syms.file[s]].path.split('/').pop()}`;
  d.title = data.syms.key[s];
  d.onclick = () => { const n = symNode[s]; select_(n); zoomTo(n); };
  return d;
}
function renderDetails(): void {
  const el = $('details');
  if (!selected) { el.style.display = 'none'; return; }
  const n = selected;
  el.style.display = 'flex'; el.innerHTML = '';
  const add = (tag: string, text: string, cls = '') => { const e = document.createElement(tag); e.textContent = text; if (cls) e.className = cls; el.appendChild(e); return e; };
  add('h3', n.r.name);
  add('div', nodePath(n), 'k');
  const callers = neighborList(n, 'in'), callees = neighborList(n, 'out');
  if (n.r.type === 3 && n.r.s !== undefined) {
    const s = n.r.s;
    add('div', `${data.syms.kind[s]} · ${LAYERS[data.syms.layer[s]]} · lines ${data.syms.l0[s]}–${data.syms.l1[s]}`);
    if (data.syms.sig[s]) add('div', data.syms.sig[s], 'k');
    const flags = [unusedSet.has(s) ? 'unused' : '', coveredSet.has(s) ? 'covered by tests' : '', hubSet.has(s) ? 'hub' : ''].filter(Boolean).join(' · ');
    if (flags) add('div', flags);
  } else {
    add('div', `${n.nsym} symbols · ${n.nfiles} files · ${n.cand ? Math.round((100 * n.cov) / n.cand) : 0}% covered · ${n.unu} unused · ${n.cyc} files in cycles`);
  }
  add('div', `${callers.length} callers · ${callees.length} callees · impact ${impactSet.size} (3 hops)`);
  const row = document.createElement('div'); row.className = 'row'; el.appendChild(row);
  const btn = (label: string, fn: () => void) => { const b = document.createElement('button'); b.textContent = label; b.onclick = fn; row.appendChild(b); };
  btn('Open', () => openNode(n)); btn('Zoom', () => zoomTo(n));
  if (n.r.type === 3) btn('Neighborhood', () => showHood(n));
  btn('Impact', () => setOverlay('impact'));
  add('div', 'Callers', 'k'); callers.slice(0, 15).forEach((s) => el.appendChild(li(s)));
  if (callers.length > 15) add('div', `… ${callers.length - 15} more`, 'k');
  add('div', 'Callees', 'k'); callees.slice(0, 15).forEach((s) => el.appendChild(li(s)));
  if (callees.length > 15) add('div', `… ${callees.length - 15} more`, 'k');
}

// ---------- neighborhood ----------
function showHood(n: Node): void {
  const el = $('hood'); el.style.display = 'flex'; el.innerHTML = '';
  const head = document.createElement('div'); head.className = 'row';
  const close = document.createElement('button'); close.textContent = 'Close'; close.onclick = () => { el.style.display = 'none'; };
  head.appendChild(close); el.appendChild(head);
  const cols = document.createElement('div'); cols.className = 'cols'; el.appendChild(cols);
  const mk = (title: string, list: number[]) => {
    const c = document.createElement('div'); c.className = 'col';
    const h4 = document.createElement('h4'); h4.textContent = `${title} (${list.length}${list.length > 40 ? ', 40 shown' : ''})`; c.appendChild(h4);
    for (const s of list.slice(0, 40)) {
      const d = document.createElement('div'); d.className = 'it'; d.style.borderColor = rgba(layerRgb(data.syms.layer[s]), 1);
      d.textContent = `${data.syms.name[s]} — ${data.files[data.syms.file[s]].path}`; d.title = data.syms.key[s];
      d.onclick = () => { const t = symNode[s]; select_(t); zoomTo(t); showHood(t); };
      c.appendChild(d);
    }
    return c;
  };
  const mid = document.createElement('div'); mid.className = 'col';
  const ctr = document.createElement('div'); ctr.className = 'center'; ctr.textContent = n.r.name;
  ctr.style.borderColor = rgba(layerRgb(n.r.l), 1); ctr.title = 'Open definition'; ctr.onclick = () => openNode(n);
  mid.appendChild(ctr);
  cols.append(mk('Callers', neighborList(n, 'in')), mid, mk('Callees', neighborList(n, 'out')));
}

// ---------- search ----------
let results: number[] = [];
let resSel = 0;
function runSearch(q: string): void {
  const box = $('results');
  q = q.trim().toLowerCase();
  if (!q) { box.style.display = 'none'; results = []; return; }
  const scored: [number, number][] = [];
  for (let s = 0; s < data.syms.name.length; s++) {
    const nm = data.syms.name[s].toLowerCase();
    const i = nm.indexOf(q);
    if (i >= 0) scored.push([s, (i === 0 ? 0 : 1000) + nm.length - Math.min(50, data.syms.deg[s])]);
    else if (data.syms.key[s].toLowerCase().includes(q)) scored.push([s, 5000]);
  }
  scored.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  results = scored.slice(0, 30).map((x) => x[0]);
  resSel = 0;
  box.innerHTML = ''; box.style.display = results.length ? 'flex' : 'none';
  results.forEach((s, i) => {
    const d = document.createElement('div'); if (i === 0) d.className = 'sel';
    d.textContent = data.syms.name[s]; const sm = document.createElement('small'); sm.textContent = `${data.syms.kind[s]} · ${data.files[data.syms.file[s]].path}`; d.appendChild(sm);
    d.onclick = () => go(s);
    box.appendChild(d);
  });
}
function go(s: number): void {
  $('results').style.display = 'none';
  const n = symNode[s];
  select_(n); zoomTo(n);
}

// ---------- overlays / legend ----------
function setOverlay(o: Overlay): void {
  overlay = o;
  document.querySelectorAll<HTMLButtonElement>('#overlays button').forEach((b) => b.classList.toggle('on', b.dataset.o === o));
  persist(); schedule();
}
function buildLegend(): void {
  const el = $('legend'); el.innerHTML = '';
  LAYERS.forEach((l, i) => {
    const d = document.createElement('div'); d.className = layerOff.has(i) ? 'off' : '';
    const sw = document.createElement('i'); sw.style.background = rgba(layerRgb(i), 1);
    d.append(sw, document.createTextNode(l));
    d.onclick = () => { if (layerOff.has(i)) layerOff.delete(i); else layerOff.add(i); buildLegend(); schedule(); };
    el.appendChild(d);
  });
}

// ---------- interaction ----------
function pick(px: number, py: number): Node | null {
  if (focusDist) {
    const near = (n: Node, r: number, slack: number) => Math.hypot(cx(n) - px, cy(n) - py) - r <= slack;
    let best: Node | null = null, bd = Infinity;
    for (const k of focusKids) { const r = Math.max(screenR(k), 3), dd = Math.hypot(cx(k) - px, cy(k) - py) - r; if (dd <= 3 && dd < bd) { bd = dd; best = k; } }
    if (best) return best;
    for (const [n, d] of focusDist) {
      const r = d === 0 ? screenR(n) : Math.max(screenR(n), HOP_R[d]);
      if (near(n, r, 3)) { const dd = Math.hypot(cx(n) - px, cy(n) - py) - r; if (dd < bd) { bd = dd; best = n; } }
    }
    if (best) return best;
  }
  const wx = (px - transform.x) / transform.k, wy = (py - transform.y) / transform.k;
  let n: Node = root, hit: Node | null = null;
  for (;;) {
    const k = n.kids.find((c) => inside(c, wx, wy));
    if (!k || (k.x1 - k.x0) * transform.k < MIN_PX || (k.y1 - k.y0) * transform.k < MIN_PX) break;
    hit = k;
    if (!expanded(k)) break;
    n = k;
  }
  return hit;
}
function tip(n: Node | null, ev?: PointerEvent): void {
  const t = $('tip');
  if (!n || !ev) { t.style.display = 'none'; return; }
  t.className = 'bar'; t.style.display = 'block';
  t.textContent = n.r.type === 3 && n.r.s !== undefined ? `${data.syms.kind[n.r.s]} ${n.r.name}${data.syms.sig[n.r.s] ? ' ' + data.syms.sig[n.r.s] : ''}` : `${n.r.name} · ${n.nsym} symbols`;
  t.style.left = Math.min(vw - 300, ev.clientX + 14) + 'px'; t.style.top = ev.clientY + 14 + 'px';
}

function resize(): void {
  dpr = window.devicePixelRatio || 1;
  vw = canvas.clientWidth; vh = canvas.clientHeight;
  canvas.width = Math.round(vw * dpr); canvas.height = Math.round(vh * dpr);
  schedule();
}

let initialised = false;
function persist(): void {
  vscode.setState({ t: { k: transform.k, x: transform.x, y: transform.y }, sel: selected?.r.key, overlay, depsMode });
}

function applyData(d: AtlasData, s: Settings, preserve: boolean): void {
  const prev = preserve ? { t: transform, sel: selected?.r.key } : null;
  settings = s;
  build(d);
  hover = null; arcCache = null;
  buildLegend();
  $('empty').style.display = d.syms.name.length ? 'none' : 'flex';
  selected = null;
  const saved = prev ?? (initialised ? null : vscode.getState());
  if (saved) {
    const t = (saved as any).t;
    const key = (saved as any).sel as string | undefined;
    if (!prev && t) { transform = zoomIdentity.translate(t.x, t.y).scale(t.k); }
    if (prev) transform = prev.t;
    if (key && byKey.has(key)) selected = byKey.get(key)!;
    if (!prev && (saved as any).overlay) { overlay = (saved as any).overlay; depsMode = !!(saved as any).depsMode; }
  }
  select(canvas).call(zoomB.transform, saved && ((saved as any).t || prev) ? transform : fitTransform(root, 0.98));
  initialised = true;
  setOverlay(overlay);
  $('deps').classList.toggle('on', depsMode);
  recomputeImpact(); renderDetails(); schedule();
}

function init(): void {
  select(canvas).call(zoomB).on('dblclick.zoom', null);
  window.addEventListener('resize', resize);
  new MutationObserver(() => { theme = readTheme(); schedule(); }).observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
  canvas.addEventListener('pointermove', (ev) => {
    if (ev.buttons) return;
    const n = pick(ev.offsetX, ev.offsetY);
    if (n !== hover) { hover = n; arcCache = null; schedule(); }
    tip(n, ev);
  });
  canvas.addEventListener('pointerleave', () => { hover = null; tip(null); arcCache = null; schedule(); });
  canvas.addEventListener('click', (ev) => {
    const n = pick(ev.offsetX, ev.offsetY);
    if (!n) { select_(null); return; }
    if (ev.metaKey || ev.ctrlKey) { openNode(n); return; }
    if (n === selected) select_(null);   // second click: back to the whole galaxy
    else {
      select_(n);
      // a gentle zoom towards the node, centred on it
      const k = Math.min(600, transform.k * 1.5), wx = (n.x0 + n.x1) / 2, wy = (n.y0 + n.y1) / 2;
      animateTo(zoomIdentity.translate(vw / 2 - wx * k, vh / 2 - wy * k).scale(k), 400);
    }
  });
  canvas.addEventListener('dblclick', (ev) => { const n = pick(ev.offsetX, ev.offsetY); if (n) zoomTo(n); });
  mini.addEventListener('click', (ev) => {
    const r = mini.getBoundingClientRect();
    const wx = ((ev.clientX - r.left) / r.width) * W, wy = ((ev.clientY - r.top) / r.height) * H;
    animateTo(zoomIdentity.translate(vw / 2 - wx * transform.k, vh / 2 - wy * transform.k).scale(transform.k), 350);
  });
  const input = $<HTMLInputElement>('search');
  input.addEventListener('input', () => runSearch(input.value));
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && results.length) go(results[resSel]);
    else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      resSel = Math.max(0, Math.min(results.length - 1, resSel + (ev.key === 'ArrowDown' ? 1 : -1)));
      [...$('results').children].forEach((c, i) => c.classList.toggle('sel', i === resSel));
      ev.preventDefault();
    } else if (ev.key === 'Escape') { $('results').style.display = 'none'; }
  });
  document.querySelectorAll<HTMLButtonElement>('#overlays button').forEach((b) => { b.onclick = () => setOverlay(b.dataset.o as Overlay); });
  $('deps').onclick = () => { depsMode = !depsMode; arcCache = null; $('deps').classList.toggle('on', depsMode); persist(); schedule(); };
  $('home').onclick = () => zoomTo(root);
  $('svg').onclick = () => { frame(); vscode.postMessage({ type: 'export', format: 'svg', data: toSvg() }); };
  $('png').onclick = () => { frame(); vscode.postMessage({ type: 'export', format: 'png', data: canvas.toDataURL('image/png').split(',')[1] }); };
  window.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { $('hood').style.display = 'none'; select_(null); } });
  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (m.type === 'data') applyData(m.data, m.settings, !!m.preserve);
    else if (m.type === 'locate') {
      let best = -1;
      data.syms.name.forEach((_, s) => {
        const f = data.files[data.syms.file[s]];
        if (f.root === m.root && f.path === m.path && data.syms.l0[s] <= m.line && m.line <= data.syms.l1[s]
          && (best < 0 || data.syms.l1[s] - data.syms.l0[s] <= data.syms.l1[best] - data.syms.l0[best])) best = s;
      });
      if (best >= 0) go(best);
    } else if (m.type === 'debug') {
      vscode.postMessage({ type: 'debug', id: m.id, result: debug(m.what) });
    }
  });
  resize();
  vscode.postMessage({ type: 'ready' });
}

/** Hooks used by the automated checks (no effect for users). */
function debug(what: string): unknown {
  if (what === 'count') { frame(); return drawnCount; }
  if (what === 'search') return results.length;
  return null;
}
(window as any).__atlas = { debug, frame, get transform() { return transform; }, zoomToKey: (k: string) => { const n = byKey.get(k); if (n) zoomTo(n, false); } };
void EDGE_KINDS;
init();
