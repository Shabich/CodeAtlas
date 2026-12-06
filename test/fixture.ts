import * as path from 'node:path';
import initSqlJs from 'sql.js';
import { wrap, OpenDb } from '../src/db';

/** Synthetic index following the CodeGraph schema (subset). No real project data. */
export async function makeFixture(): Promise<OpenDb> {
  const sql = await initSqlJs({ locateFile: (f) => path.join(__dirname, '../node_modules/sql.js/dist', f) });
  const d = new sql.Database();
  d.run(`CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT, language TEXT,
    start_line INT, end_line INT, signature TEXT, decorators TEXT, is_exported INT DEFAULT 0);
    CREATE TABLE edges (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, target TEXT, kind TEXT, line INT);
    CREATE TABLE files (path TEXT PRIMARY KEY, language TEXT);`);
  const files = ['api/users/user.controller.ts', 'api/users/user.service.ts', 'api/users/user.module.ts',
    'api/billing/billing.service.ts', 'api/billing/invoice.dto.ts', 'web/app/app.component.tsx', 'api/users/user.service.spec.ts'];
  for (const f of files) d.run('INSERT INTO files VALUES (?,?)', [f, 'typescript']);
  const node = (id: string, kind: string, name: string, qn: string, file: string, l0: number, l1: number, dec = '') =>
    d.run('INSERT INTO nodes (id,kind,name,qualified_name,file_path,language,start_line,end_line,signature,decorators) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [id, kind, name, qn, file, 'typescript', l0, l1, '()', dec]);
  node('c1', 'class', 'UserController', 'UserController', files[0], 1, 40, '["Controller"]');
  node('c1.get', 'method', 'get', 'UserController::get', files[0], 5, 15, '["Get"]');
  node('s1', 'class', 'UserService', 'UserService', files[1], 1, 60);
  node('s1.find', 'method', 'find', 'UserService::find', files[1], 3, 20);
  node('s1.dead', 'method', 'neverCalled', 'UserService::neverCalled', files[1], 22, 30);
  node('m1', 'class', 'UserModule', 'UserModule', files[2], 1, 10);
  node('b1', 'class', 'BillingService', 'BillingService', files[3], 1, 80);
  node('b1.pay', 'method', 'pay', 'BillingService::pay', files[3], 4, 30);
  node('d1', 'interface', 'InvoiceDto', 'InvoiceDto', files[4], 1, 12);
  node('a1', 'function', 'AppComponent', 'AppComponent', files[5], 1, 25);
  node('t1', 'function', 'testFind', 'testFind', files[6], 1, 10);
  node('p1', 'property', 'repo', 'UserService::repo', files[1], 2, 2);
  const edge = (s: string, t: string, k: string) => d.run('INSERT INTO edges (source,target,kind) VALUES (?,?,?)', [s, t, k]);
  edge('c1', 'c1.get', 'contains'); edge('s1', 's1.find', 'contains'); edge('s1', 's1.dead', 'contains'); edge('b1', 'b1.pay', 'contains');
  edge('c1.get', 's1.find', 'calls');
  edge('s1.find', 'b1.pay', 'calls');
  edge('b1.pay', 's1.find', 'calls'); // cycle user.service <-> billing.service
  edge('b1.pay', 'd1', 'references');
  edge('t1', 's1.find', 'calls');
  edge('a1', 'c1.get', 'calls');
  edge('p1', 'b1', 'references'); // from a property: maps to enclosing class UserService
  const bytes = d.export();
  d.close();
  return wrap(sql, bytes);
}
