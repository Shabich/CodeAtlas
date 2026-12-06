import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { openReadOnly } from './db';
import { buildProject, mergeProjects, ProjectBuild } from './model';
import { AtlasData, BuildOptions } from './types';

interface Project { name: string; dbPath: string; dir: string }

let panel: vscode.WebviewPanel | undefined;
let ready = false;
let pending: unknown[] = [];
let current: Project[] = [];
let projects: Project[] = [];
let watchers: vscode.Disposable[] = [];
let reloadTimer: NodeJS.Timeout | undefined;
let lastRoots: Project[] = [];

const cfg = () => vscode.workspace.getConfiguration('codegraph.atlas');

export async function discover(): Promise<Project[]> {
  const found = await vscode.workspace.findFiles('**/.codegraph/codegraph.db', '**/node_modules/**', 200);
  const list = found.map((u) => {
    const dir = path.dirname(path.dirname(u.fsPath));
    const folder = vscode.workspace.getWorkspaceFolder(u);
    const rel = folder ? path.relative(folder.uri.fsPath, dir) : '';
    return { name: rel || path.basename(dir), dbPath: u.fsPath, dir };
  });
  return list.sort((a, b) => a.name.localeCompare(b.name));
}

function options(): BuildOptions {
  const c = cfg();
  return {
    sizeMetric: c.get<'lines' | 'symbols'>('sizeMetric', 'lines'),
    exclude: c.get<string[]>('exclude', []),
    layerRules: c.get('layerRules', []),
  };
}

async function load(ctx: vscode.ExtensionContext, list: Project[]): Promise<AtlasData> {
  const wasmDir = path.join(ctx.extensionPath, 'dist');
  const builds: ProjectBuild[] = [];
  for (const [i, p] of list.entries()) {
    const db = await openReadOnly(wasmDir, p.dbPath);
    try { builds.push(buildProject(db, p.name, i, options())); } finally { db.close(); }
  }
  lastRoots = list;
  return mergeProjects(builds);
}

async function push(ctx: vscode.ExtensionContext, preserve: boolean): Promise<void> {
  if (!panel) return;
  try {
    const data = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Atlas: reading index' }, () => load(ctx, current));
    post({ type: 'data', data, preserve, settings: { layerColors: cfg().get('layerColors', {}), maxArcs: cfg().get('maxArcs', 50), sizeMetric: cfg().get('sizeMetric', 'lines') } });
  } catch (e) {
    vscode.window.showErrorMessage(`Atlas: cannot read the index (${(e as Error).message})`);
  }
}

function post(msg: unknown): void {
  if (panel && ready) void panel.webview.postMessage(msg); else pending.push(msg);
}

function watch(ctx: vscode.ExtensionContext): void {
  watchers.forEach((w) => w.dispose());
  watchers = [];
  if (!cfg().get('autoReload', true)) return;
  for (const p of current) {
    const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(path.dirname(p.dbPath), 'codegraph.db*'));
    const fire = () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(() => void push(ctx, true), 1500); };
    watchers.push(w, w.onDidChange(fire), w.onDidCreate(fire));
  }
}

function html(ctx: vscode.ExtensionContext, wv: vscode.Webview): string {
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const js = wv.asWebviewUri(vscode.Uri.joinPath(ctx.extensionUri, 'dist', 'webview.js'));
  const css = wv.asWebviewUri(vscode.Uri.joinPath(ctx.extensionUri, 'media', 'atlas.css'));
  const overlays = [['none', 'Map'], ['impact', 'Impact'], ['coverage', 'Coverage'], ['unused', 'Unused'], ['cycles', 'Cycles'], ['hubs', 'Hubs']]
    .map(([o, l]) => `<button data-o="${o}">${l}</button>`).join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${wv.cspSource} data:; style-src ${wv.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${css}"></head><body>
<canvas id="map"></canvas>
<canvas id="mini"></canvas>
<div id="top" class="bar">
  <input id="search" placeholder="Search a symbol…" autocomplete="off">
  <span id="overlays">${overlays}</span>
  <button id="deps" title="Aggregate dependencies between regions">Dependencies</button>
  <button id="home" title="Fit the whole map">Fit</button>
  <button id="svg">SVG</button><button id="png">PNG</button>
  <div id="crumbs"></div>
</div>
<div id="results" class="bar"></div>
<div id="details" class="bar"></div>
<div id="hood"></div>
<div id="legend" class="bar"></div>
<div id="foot" class="bar"><span id="count"></span> · <span id="scale"></span></div>
<div id="tip"></div>
<div id="empty">No symbols found in this index.<br>Run <code>codegraph index</code> first.</div>
<script nonce="${nonce}" src="${js}"></script></body></html>`;
}

async function openPanel(ctx: vscode.ExtensionContext): Promise<void> {
  if (panel) { panel.reveal(); return; }
  projects = await discover();
  if (!projects.length) {
    vscode.window.showWarningMessage('Atlas: no .codegraph/codegraph.db found in this workspace. Run "codegraph init" and "codegraph index".');
    return;
  }
  current = await chooseProjects(ctx, false);
  if (!current.length) return;
  panel = vscode.window.createWebviewPanel('codegraphAtlas', 'Atlas', vscode.ViewColumn.Active, {
    enableScripts: true, retainContextWhenHidden: true,
    localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'dist'), vscode.Uri.joinPath(ctx.extensionUri, 'media')],
  });
  ready = false; pending = [];
  panel.webview.html = html(ctx, panel.webview);
  panel.onDidDispose(() => { panel = undefined; ready = false; watchers.forEach((w) => w.dispose()); watchers = []; });
  panel.webview.onDidReceiveMessage((m) => void onMessage(ctx, m));
  watch(ctx);
}

async function chooseProjects(ctx: vscode.ExtensionContext, ask: boolean): Promise<Project[]> {
  if (projects.length === 1) return projects;
  if (cfg().get('continents', false)) return projects;
  const saved = ctx.workspaceState.get<string>('atlas.project');
  const found = projects.find((p) => p.name === saved);
  if (found && !ask) return [found];
  const pick = await vscode.window.showQuickPick(
    projects.map((p) => ({ label: p.name, description: p.dbPath === found?.dbPath ? 'current' : '', p })),
    { placeHolder: 'Select the project to map' },
  );
  if (!pick) return found ? [found] : [];
  await ctx.workspaceState.update('atlas.project', pick.p.name);
  return [pick.p];
}

async function onMessage(ctx: vscode.ExtensionContext, m: any): Promise<void> {
  if (m.type === 'ready') {
    ready = true;
    await push(ctx, false);
    for (const p of pending.splice(0)) void panel?.webview.postMessage(p);
  } else if (m.type === 'open') {
    const p = lastRoots[m.root];
    if (!p) return;
    const target = path.join(p.dir, m.path);
    if (!target.startsWith(p.dir) || !fs.existsSync(target)) return;
    const doc = await vscode.workspace.openTextDocument(target);
    const line = Math.max(0, (m.line ?? 1) - 1);
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, selection: new vscode.Range(line, 0, line, 0) });
  } else if (m.type === 'export') {
    const svg = m.format === 'svg';
    const uri = await vscode.window.showSaveDialog({ filters: svg ? { SVG: ['svg'] } : { PNG: ['png'] }, defaultUri: vscode.Uri.file(path.join(current[0]?.dir ?? '.', `atlas.${m.format}`)) });
    if (uri) await vscode.workspace.fs.writeFile(uri, svg ? Buffer.from(m.data, 'utf8') : Buffer.from(m.data, 'base64'));
  }
}

export function activate(ctx: vscode.ExtensionContext): void {
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  status.text = '$(map) Atlas';
  status.tooltip = 'Open the CodeGraph Atlas map';
  status.command = 'codegraph.atlas.open';
  status.show();
  if (cfg().get('openOnStart', false)) void openPanel(ctx);
  const side = vscode.window.createTreeView('codegraph.atlas.sidebar', {
    treeDataProvider: { getTreeItem: (e: never) => e, getChildren: () => [] },
  });
  side.onDidChangeVisibility((e) => { if (e.visible && !panel) void openPanel(ctx); });
  ctx.subscriptions.push(
    status,
    side,
    vscode.commands.registerCommand('codegraph.atlas.open', () => openPanel(ctx)),
    vscode.commands.registerCommand('codegraph.atlas.selectProject', async () => {
      projects = await discover();
      const chosen = await chooseProjects(ctx, true);
      if (!chosen.length) return;
      current = chosen;
      if (!panel) await openPanel(ctx); else { watch(ctx); await push(ctx, false); }
    }),
    vscode.commands.registerCommand('codegraph.atlas.locate', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) return;
      if (!panel) await openPanel(ctx);
      const file = ed.document.uri.fsPath;
      const idx = lastRoots.length ? lastRoots : current;
      const root = idx.findIndex((p) => file.startsWith(p.dir + path.sep));
      if (root < 0) { vscode.window.showInformationMessage('Atlas: this file is not part of the displayed index.'); return; }
      post({ type: 'locate', root, path: path.relative(idx[root].dir, file).split(path.sep).join('/'), line: ed.selection.active.line + 1 });
      panel?.reveal();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('codegraph.atlas') && panel) { watch(ctx); void push(ctx, true); }
    }),
  );
}

export function deactivate(): void { watchers.forEach((w) => w.dispose()); }
