/** Shared between the extension host and the webview (types only). */

export const LAYERS = ['controller', 'service', 'module', 'model', 'dto', 'component', 'screen', 'other'] as const;
export type Layer = (typeof LAYERS)[number];

export const EDGE_KINDS = ['calls', 'references', 'instantiates', 'extends', 'implements'] as const;

export interface Region {
  /** Stable key, identical between two loads of the same index. */
  key: string;
  name: string;
  /** 0 = root/continent, 1 = directory, 2 = file, 3 = symbol */
  type: 0 | 1 | 2 | 3;
  /** Surface weight. */
  v: number;
  /** Index into `syms` when type === 3. */
  s?: number;
  /** Index into `files` when type === 2. */
  f?: number;
  /** Dominant layer index (into LAYERS). */
  l: number;
  c?: Region[];
}

export interface Syms {
  name: string[];
  kind: string[];
  file: number[];
  l0: number[];
  l1: number[];
  layer: number[];
  sig: string[];
  key: string[];
  /** in/out distinct-neighbour degree */
  deg: number[];
}

export interface FileInfo {
  path: string;
  root: number;
  test: boolean;
}

export interface AtlasData {
  roots: string[];
  tree: Region;
  syms: Syms;
  files: FileInfo[];
  /** flat triplets [source, target, kindIndex] over symbol indexes */
  edges: number[];
  /** flat triplets [fileSource, fileTarget, count], cross-file only */
  fileEdges: number[];
  /** symbol indexes */
  hubs: number[];
  unused: number[];
  covered: number[];
  /** each cycle is a list of file indexes */
  cycles: number[][];
  stats: { nodes: Record<string, number>; edges: Record<string, number>; symbols: number };
}

export interface LayerRule { layer: string; pattern: string }

export interface BuildOptions {
  sizeMetric: 'lines' | 'symbols';
  exclude: string[];
  layerRules: LayerRule[];
}

export interface Db {
  all(sql: string, params?: unknown[]): Record<string, any>[];
}
