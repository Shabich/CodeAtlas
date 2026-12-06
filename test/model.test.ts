import { describe, it, expect, beforeAll } from 'vitest';
import { buildProject, detectLayer, findCycles, mergeProjects } from '../src/model';
import { LAYERS, Region } from '../src/types';
import { makeFixture } from './fixture';

let data: ReturnType<typeof buildProject>['data'];
const idx = (name: string) => data.syms.name.indexOf(name);
const find = (r: Region, name: string): Region | undefined =>
  r.name === name ? r : r.c?.map((c) => find(c, name)).find(Boolean);

beforeAll(async () => { data = buildProject(await makeFixture(), 'demo', 0).data; });

describe('region tree', () => {
  it('nests project > dirs > files > classes > methods', () => {
    const cls = find(data.tree, 'UserService')!;
    expect(cls.type).toBe(3);
    expect(cls.c!.map((c) => c.name).sort()).toEqual(['find', 'neverCalled']);
    expect(find(data.tree, 'user.service.ts')!.type).toBe(2);
  });
  it('weights a parent by the sum of its children', () => {
    const walk = (r: Region): void => { if (r.c && r.type < 3) expect(r.v).toBe(r.c.reduce((a, c) => a + c.v, 0)); r.c?.forEach(walk); };
    walk(data.tree);
  });
  it('is deterministic', async () => {
    const again = buildProject(await makeFixture(), 'demo', 0).data;
    expect(JSON.stringify(again)).toBe(JSON.stringify(data));
  });
  it('collapses single-child directory chains', () => {
    expect(data.tree.c!.map((c) => c.name).sort()).toEqual(['api', 'web/app']);
  });
});

describe('aggregates', () => {
  it('lifts non-symbol endpoints to the enclosing symbol', () => {
    const pairs = [] as string[];
    for (let i = 0; i < data.edges.length; i += 3) pairs.push(`${data.syms.name[data.edges[i]]}>${data.syms.name[data.edges[i + 1]]}`);
    expect(pairs).toContain('UserService>BillingService');
    expect(pairs).toContain('get>find');
  });
  it('aggregates edges per file pair', () => {
    const f = (p: string) => data.files.findIndex((x) => x.path === p);
    const a = f('api/users/user.service.ts'), b = f('api/billing/billing.service.ts');
    const t = [] as string[];
    for (let i = 0; i < data.fileEdges.length; i += 3) t.push(data.fileEdges.slice(i, i + 3).join(','));
    expect(t).toContain(`${a},${b},2`);
    expect(t).toContain(`${b},${a},1`);
  });
  it('computes degrees and hubs', () => {
    expect(data.syms.deg[idx("find")]).toBe(3);
    expect(data.hubs.every((h) => data.syms.deg[h] >= 5)).toBe(true);
  });
  it('finds cycles between files', () => {
    expect(data.cycles).toHaveLength(1);
    expect(data.cycles[0].map((f) => data.files[f].path).sort()).toEqual(['api/billing/billing.service.ts', 'api/users/user.service.ts']);
  });
  it('flags unused code but not decorated handlers', () => {
    const names = data.unused.map((i) => data.syms.name[i]);
    expect(names).toContain('neverCalled');
    expect(names).not.toContain('get');
  });
  it('marks code reached from tests as covered', () => {
    expect(data.covered.map((i) => data.syms.name[i])).toContain('find');
  });
  it('counts nodes and edges by kind', () => {
    expect(data.stats.nodes.class).toBe(4);
    expect(data.stats.edges.contains).toBe(4);
  });
});

describe('helpers', () => {
  it('detects layers', () => {
    const L = (n: string, k: string, p: string, d = '') => LAYERS[detectLayer(n, k, p, d, [])];
    expect(L('UserController', 'class', 'a.ts')).toBe('controller');
    expect(L('X', 'class', 'a/x.module.ts')).toBe('module');
    expect(L('InvoiceDto', 'interface', 'a.ts')).toBe('dto');
    expect(L('Foo', 'class', 'a.ts')).toBe('other');
    expect(LAYERS[detectLayer('Foo', 'class', 'lib/x.ts', '', [{ layer: 'service', pattern: '^lib/' }])]).toBe('service');
  });
  it('finds a 3-cycle and ignores a chain', () => {
    expect(findCycles(4, [0, 1, 1, 1, 2, 1, 2, 0, 1, 2, 3, 1])).toEqual([[0, 1, 2]]);
  });
  it('merges projects into continents', async () => {
    const a = buildProject(await makeFixture(), 'a', 0), b = buildProject(await makeFixture(), 'b', 1);
    const m = mergeProjects([a, b]);
    expect(m.tree.c!.map((c) => c.name).sort()).toEqual(['a', 'b']);
    expect(m.syms.name.length).toBe(a.data.syms.name.length * 2);
    expect(m.edges[m.edges.length - 3]).toBeGreaterThanOrEqual(a.data.syms.name.length);
  });
});
