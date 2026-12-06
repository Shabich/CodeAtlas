import { build, context } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
const watch = process.argv.includes('--watch');
mkdirSync('dist', { recursive: true });
copyFileSync('node_modules/sql.js/dist/sql-wasm.wasm', 'dist/sql-wasm.wasm');
const common = { bundle: true, sourcemap: false, minify: false, logLevel: 'info' };
const targets = [
  { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', platform: 'node', format: 'cjs', external: ['vscode'], target: 'node18' },
  { ...common, entryPoints: ['media/main.ts'], outfile: 'dist/webview.js', platform: 'browser', format: 'iife', target: 'chrome110' },
];
if (watch) { for (const t of targets) await (await context(t)).watch(); }
else for (const t of targets) await build(t);
