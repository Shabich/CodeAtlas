import { AtlasData, BuildOptions, Db, EDGE_KINDS, FileInfo, LAYERS, Region, Syms } from './types';

const SYMBOL_KINDS = ['class', 'interface', 'function', 'method', 'enum', 'type_alias', 'constant', 'variable'];
const CONTAINER_KINDS = new Set(['class', 'interface', 'enum']);
const EDGE_LIST = EDGE_KINDS.map((k) => `'${k}'`).join(',');
const TEST_RE = /(\.|_)(spec|test|e2e-spec)\.[a-z]+$|(^|\/)(__tests__|tests?|e2e)\//i;

export const DEFAULT_OPTIONS: BuildOptions = { sizeMetric: 'lines', exclude: [], layerRules: [] };

export function isTestPath(p: string): boolean {
  return TEST_RE.test(p);
}

/** Layer deduced from rules, decorators, name and path. Returns an index into LAYERS. */
export function detectLayer(
  name: string, kind: string, path: string, decorators: string, rules: BuildOptions['layerRules'],
): number {
  const idx = (l: string) => {
    const i = (LAYERS as readonly string[]).indexOf(l);
    return i < 0 ? LAYERS.length - 1 : i;
  };
  for (const r of rules) {
    try {
      if (new RegExp(r.pattern).test(path)) return idx(r.layer);
    } catch { /* bad regex: ignore */ }
  }
  const p = path.toLowerCase();
  if (/controller/i.test(decorators) || /controller$/i.test(name) || /\.controller\./.test(p)) return idx('controller');
  if (kind === 'class' && (/module$/i.test(name) || /\.module\./.test(p))) return idx('module');
  if (/dto$/i.test(name) || /\.dto\./.test(p)) return idx('dto');
  if (/(entity|model|schema)$/i.test(name) || /\.(entity|model|schema)\./.test(p)) return idx('model');
  if (/(screen|page)$/i.test(name) || /\/(screens?|pages?)\//.test(p)) return idx('screen');
  if (/component$/i.test(name) || /\.component\./.test(p) || (/\.(tsx|jsx)$/.test(p) && kind !== 'interface' && kind !== 'type_alias')) return idx('component');
  if (/(service|provider|repository)$/i.test(name) || /\.(service|provider|repository)\./.test(p)) return idx('service');
  return idx('other');
}

interface Raw { id: string; kind: string; name: string; qn: string; file: string; l0: number; l1: number; sig: string; dec: string }

export interface ProjectBuild { data: AtlasData; name: string }

function emptySyms(): Syms {
  return { name: [], kind: [], file: [], l0: [], l1: [], layer: [], sig: [], key: [], deg: [] };
}

/** Build the atlas for one `.codegraph` database. `root` is the index in `roots`. */
export function buildProject(db: Db, name: string, root: number, opts: BuildOptions = DEFAULT_OPTIONS): ProjectBuild {
  const excludes = opts.exclude.flatMap((e) => { try { return [new RegExp(e)]; } catch { return []; } });
  const keepFile = (p: string) => !excludes.some((r) => r.test(p));

  const nodeStats: Record<string, number> = {};
  for (const r of db.all('SELECT kind, COUNT(*) AS n FROM nodes GROUP BY kind')) nodeStats[r.kind] = r.n;
  const edgeStats: Record<string, number> = {};
  for (const r of db.all('SELECT kind, COUNT(*) AS n FROM edges GROUP BY kind')) edgeStats[r.kind] = r.n;

  const files: FileInfo[] = [];
  const fileIdx = new Map<string, number>();
  const addFile = (p: string) => {
    const known = fileIdx.get(p);
    if (known !== undefined) return known;
    files.push({ path: p, root, test: isTestPath(p) });
    fileIdx.set(p, files.length - 1);
    return files.length - 1;
  };
  for (const r of db.all('SELECT path FROM files ORDER BY path')) if (keepFile(r.path)) addFile(r.path);

  const rows = db.all(
    `SELECT id, kind, name, qualified_name AS qn, file_path AS file, start_line AS l0, end_line AS l1,
            COALESCE(signature,'') AS sig, COALESCE(decorators,'') AS dec
       FROM nodes WHERE kind IN (${SYMBOL_KINDS.map((k) => `'${k}'`).join(',')})
       ORDER BY file_path, start_line, end_line DESC, qualified_name, id`,
  ) as Raw[];
  const syms = emptySyms();
  const idToSym = new Map<string, number>();
  const seenKeys = new Set<string>();
  const perFile = new Map<number, number[]>();
  const decorated = new Set<number>();
  for (const r of rows) {
    if (!keepFile(r.file)) continue;
    const f = addFile(r.file);
    let key = `${root}:${r.file}#${r.qn}`;
    if (seenKeys.has(key)) key += `@${r.l0}`;
    seenKeys.add(key);
    const i = syms.name.length;
    syms.name.push(r.name); syms.kind.push(r.kind); syms.file.push(f);
    syms.l0.push(r.l0); syms.l1.push(Math.max(r.l1, r.l0));
    syms.layer.push(detectLayer(r.name, r.kind, r.file, r.dec, opts.layerRules));
    syms.sig.push(r.sig); syms.key.push(key); syms.deg.push(0);
    idToSym.set(r.id, i);
    if (r.dec && r.dec !== '[]') decorated.add(i);
    if (!perFile.has(f)) perFile.set(f, []);
    perFile.get(f)!.push(i);
  }
  const n = syms.name.length;

  // Parent relation through `contains`
  const parent = new Array<number>(n).fill(-1);
  for (const r of db.all(`SELECT source, target FROM edges WHERE kind = 'contains'`)) {
    const s = idToSym.get(r.source), t = idToSym.get(r.target);
    if (s !== undefined && t !== undefined && CONTAINER_KINDS.has(syms.kind[s]) && s !== t) parent[t] = s;
  }

  // Edges between symbols; endpoints that are not symbols map to the enclosing symbol
  const other = new Map<string, [string, number]>();
  for (const r of db.all(`SELECT id, file_path AS f, start_line AS l FROM nodes WHERE kind IN ('property','field','enum_member','route')`)) {
    other.set(r.id, [r.f, r.l]);
  }
  const enclosing = (id: string): number => {
    const direct = idToSym.get(id);
    if (direct !== undefined) return direct;
    const o = other.get(id);
    if (!o) return -1;
    const f = fileIdx.get(o[0]);
    const list = f === undefined ? undefined : perFile.get(f);
    if (!list) return -1;
    let best = -1;
    for (const s of list) {
      if (syms.l0[s] <= o[1] && o[1] <= syms.l1[s] && (best < 0 || syms.l1[s] - syms.l0[s] <= syms.l1[best] - syms.l0[best])) best = s;
    }
    return best;
  };
  const edgeSeen = new Set<string>();
  const edges: number[] = [];
  for (const r of db.all(`SELECT source, target, kind FROM edges WHERE kind IN (${EDGE_LIST}) ORDER BY id`)) {
    const s = enclosing(r.source), t = enclosing(r.target);
    if (s < 0 || t < 0 || s === t) continue;
    const k = EDGE_KINDS.indexOf(r.kind);
    const key = `${s},${t},${k}`;
    if (edgeSeen.has(key)) continue;
    edgeSeen.add(key);
    edges.push(s, t, k);
  }

  // Degrees and in-degrees, computed in SQL
  for (const r of db.all(
    `SELECT n, COUNT(DISTINCT m) AS d FROM (
        SELECT source AS n, target AS m FROM edges WHERE kind IN (${EDGE_LIST}) AND source <> target
        UNION SELECT target, source FROM edges WHERE kind IN (${EDGE_LIST}) AND source <> target
     ) GROUP BY n`,
  )) {
    const s = idToSym.get(r.n);
    if (s !== undefined) syms.deg[s] = r.d;
  }
  const incoming = new Map<string, number>();
  for (const r of db.all(
    `SELECT target AS t, COUNT(*) AS c FROM edges WHERE kind IN (${EDGE_LIST}) AND source <> target GROUP BY target`,
  )) incoming.set(r.t, r.c);

  // File level aggregates, computed in SQL; also the input of the cycle search
  const fileEdges: number[] = [];
  for (const r of db.all(
    `SELECT a.file_path AS fa, b.file_path AS fb, COUNT(*) AS c
       FROM edges e JOIN nodes a ON a.id = e.source JOIN nodes b ON b.id = e.target
      WHERE e.kind IN (${EDGE_LIST}) AND a.file_path <> b.file_path
      GROUP BY fa, fb ORDER BY fa, fb`,
  )) {
    const a = fileIdx.get(r.fa), b = fileIdx.get(r.fb);
    if (a !== undefined && b !== undefined) fileEdges.push(a, b, r.c);
  }
  const cycles = findCycles(files.length, fileEdges);

  // Hubs, unused code, covered code
  const order = [...Array(n).keys()].sort((a, b) => syms.deg[b] - syms.deg[a] || a - b);
  const hubCount = Math.min(n, Math.max(25, Math.round(n * 0.01)));
  const hubs = order.slice(0, hubCount).filter((i) => syms.deg[i] >= 5);
  const symToId: string[] = new Array(n);
  for (const [id, i] of idToSym) symToId[i] = id;
  const unused: number[] = [];
  for (let i = 0; i < n; i++) {
    const k = syms.kind[i];
    if (!(k === 'function' || k === 'method' || k === 'class')) continue;
    if (syms.name[i] === 'constructor' || files[syms.file[i]].test || decorated.has(i)) continue;
    if (!incoming.get(symToId[i])) unused.push(i);
  }
  const covered = computeCovered(n, edges, (s) => files[syms.file[s]].test);

  const tree = buildTree(name, syms, parent, perFile, files, root, opts);
  const data: AtlasData = {
    roots: [name], tree, syms, files, edges, fileEdges, hubs, unused, covered, cycles,
    stats: { nodes: nodeStats, edges: edgeStats, symbols: n },
  };
  return { data, name };
}

/** Symbols reachable from test code through at most two hops. */
export function computeCovered(n: number, edges: number[], isTestSym: (s: number) => boolean): number[] {
  const out: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < edges.length; i += 3) out[edges[i]].push(edges[i + 1]);
  const depth = new Int8Array(n).fill(-1);
  let frontier: number[] = [];
  for (let s = 0; s < n; s++) if (isTestSym(s)) { depth[s] = 0; frontier.push(s); }
  for (let d = 1; d <= 2; d++) {
    const next: number[] = [];
    for (const s of frontier) for (const t of out[s]) if (depth[t] < 0) { depth[t] = d; next.push(t); }
    frontier = next;
  }
  const res: number[] = [];
  for (let s = 0; s < n; s++) if (depth[s] > 0 && !isTestSym(s)) res.push(s);
  return res;
}

/** Strongly connected components (size > 1) of the file graph, iterative Tarjan. */
export function findCycles(n: number, fileEdges: number[]): number[][] {
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < fileEdges.length; i += 3) adj[fileEdges[i]].push(fileEdges[i + 1]);
  const index = new Int32Array(n).fill(-1), low = new Int32Array(n);
  const onStack = new Uint8Array(n);
  const stack: number[] = [];
  const out: number[][] = [];
  let counter = 0;
  for (let v0 = 0; v0 < n; v0++) {
    if (index[v0] >= 0) continue;
    const work: [number, number][] = [[v0, 0]];
    index[v0] = low[v0] = counter++; stack.push(v0); onStack[v0] = 1;
    while (work.length) {
      const top = work[work.length - 1];
      const [v, i] = top;
      if (i < adj[v].length) {
        top[1]++;
        const w = adj[v][i];
        if (index[w] < 0) { index[w] = low[w] = counter++; stack.push(w); onStack[w] = 1; work.push([w, 0]); }
        else if (onStack[w]) low[v] = Math.min(low[v], index[w]);
      } else {
        work.pop();
        if (work.length) { const p = work[work.length - 1][0]; low[p] = Math.min(low[p], low[v]); }
        if (low[v] === index[v]) {
          const comp: number[] = [];
          let w: number;
          do { w = stack.pop()!; onStack[w] = 0; comp.push(w); } while (w !== v);
          if (comp.length > 1) out.push(comp.sort((a, b) => a - b));
        }
      }
    }
  }
  return out.sort((a, b) => b.length - a.length || a[0] - b[0]).slice(0, 200);
}

function dominant(counts: Map<number, number>): number {
  const other = LAYERS.length - 1;
  let best = other, bw = -1;
  for (const [l, w] of [...counts.entries()].sort((a, b) => a[0] - b[0])) {
    const weight = l === other ? w * 0.5 : w;
    if (weight > bw) { bw = weight; best = l; }
  }
  return best;
}

const byValueThenName = (a: Region, b: Region) => b.v - a.v || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function buildTree(
  projectName: string, syms: Syms, parent: number[], perFile: Map<number, number[]>,
  files: FileInfo[], root: number, opts: BuildOptions,
): Region {
  const weight = (s: number) => (opts.sizeMetric === 'lines' ? Math.max(1, syms.l1[s] - syms.l0[s] + 1) : 1);
  const children = new Map<number, number[]>();
  for (let s = 0; s < parent.length; s++) {
    if (parent[s] >= 0) {
      if (!children.has(parent[s])) children.set(parent[s], []);
      children.get(parent[s])!.push(s);
    }
  }
  const symRegion = (s: number): Region => {
    const kids = (children.get(s) ?? []).map(symRegion).sort(byValueThenName);
    const r: Region = { key: syms.key[s], name: syms.name[s], type: 3, v: weight(s), s, l: syms.layer[s] };
    if (kids.length) {
      r.c = kids;
      r.v = kids.reduce((a, k) => a + k.v, 0) + 1;
    }
    return r;
  };
  const rootRegion: Region = { key: `${root}:`, name: projectName, type: 0, v: 0, l: LAYERS.length - 1, c: [] };
  const dirs = new Map<string, Region>([['', rootRegion]]);
  files.forEach((f, fi) => {
    if (f.root !== root) return;
    const tops = (perFile.get(fi) ?? []).filter((s) => parent[s] < 0).map(symRegion).sort(byValueThenName);
    const counts = new Map<number, number>();
    for (const t of tops) counts.set(t.l, (counts.get(t.l) ?? 0) + t.v);
    const region: Region = {
      key: `${root}:${f.path}`, name: f.path.split('/').pop()!, type: 2, f: fi,
      v: tops.reduce((a, k) => a + k.v, 0) || 1, l: dominant(counts),
    };
    if (tops.length) region.c = tops;
    const parts = f.path.split('/');
    let cur = '';
    let parentRegion = rootRegion;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      let d = dirs.get(cur);
      if (!d) {
        d = { key: `${root}:${cur}/`, name: parts[i], type: 1, v: 0, l: 0, c: [] };
        dirs.set(cur, d);
        parentRegion.c!.push(d);
      }
      parentRegion = d;
    }
    parentRegion.c!.push(region);
  });
  const finish = (r: Region): void => {
    let kids = r.c;
    if (r.type >= 2 || !kids) return;
    kids.forEach(finish);
    // collapse single-directory chains: a/b/c becomes one region
    while (r.type === 1 && kids.length === 1 && kids[0].type === 1) {
      const only: Region = kids[0];
      r.name = `${r.name}/${only.name}`; r.key = only.key;
      kids = only.c ?? [];
    }
    kids.sort(byValueThenName);
    r.c = kids;
    r.v = kids.reduce((a, k) => a + k.v, 0);
    const counts = new Map<number, number>();
    for (const k of kids) counts.set(k.l, (counts.get(k.l) ?? 0) + k.v);
    r.l = dominant(counts);
  };
  finish(rootRegion);
  return rootRegion;
}

/** Merge several project builds into one atlas: each project becomes a continent. */
export function mergeProjects(builds: ProjectBuild[]): AtlasData {
  if (builds.length === 1) return builds[0].data;
  const merged: AtlasData = {
    roots: [], tree: { key: 'atlas:', name: 'workspace', type: 0, v: 0, l: LAYERS.length - 1, c: [] },
    syms: emptySyms(), files: [], edges: [], fileEdges: [], hubs: [], unused: [], covered: [], cycles: [],
    stats: { nodes: {}, edges: {}, symbols: 0 },
  };
  for (const b of builds) {
    const d = b.data;
    const so = merged.syms.name.length, fo = merged.files.length;
    const ro = merged.roots.length;
    merged.roots.push(...d.roots);
    for (const k of Object.keys(d.syms) as (keyof Syms)[]) {
      const dst = merged.syms[k] as unknown[];
      const src = d.syms[k] as unknown[];
      if (k === 'file') for (const v of src as number[]) dst.push(v + fo);
      else for (const v of src) dst.push(v);
    }
    merged.files.push(...d.files.map((f) => ({ ...f, root: ro })));
    for (let i = 0; i < d.edges.length; i += 3) merged.edges.push(d.edges[i] + so, d.edges[i + 1] + so, d.edges[i + 2]);
    for (let i = 0; i < d.fileEdges.length; i += 3) merged.fileEdges.push(d.fileEdges[i] + fo, d.fileEdges[i + 1] + fo, d.fileEdges[i + 2]);
    for (const v of d.hubs) merged.hubs.push(v + so);
    for (const v of d.unused) merged.unused.push(v + so);
    for (const v of d.covered) merged.covered.push(v + so);
    for (const c of d.cycles) merged.cycles.push(c.map((v) => v + fo));
    const shift = (r: Region): Region => ({
      ...r,
      s: r.s === undefined ? undefined : r.s + so,
      f: r.f === undefined ? undefined : r.f + fo,
      key: `${ro}|${r.key}`,
      c: r.c?.map(shift),
    });
    merged.tree.c!.push(shift(d.tree));
    merged.tree.v += d.tree.v;
    merged.stats.symbols += d.stats.symbols;
    for (const [k, v] of Object.entries(d.stats.nodes)) merged.stats.nodes[k] = (merged.stats.nodes[k] ?? 0) + v;
    for (const [k, v] of Object.entries(d.stats.edges)) merged.stats.edges[k] = (merged.stats.edges[k] ?? 0) + v;
  }
  merged.tree.c!.sort(byValueThenName);
  return merged;
}
