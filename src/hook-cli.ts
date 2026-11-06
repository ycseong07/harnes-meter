#!/usr/bin/env node
// Claude Code hook entry: `node /abs/path/src/hook-cli.ts` for every hook event. Must never fail the session.
import fs from 'node:fs';
import path from 'node:path';
import { openDb, DEFAULT_DB } from './db.ts';
import { recordHookEvent } from './hooks.ts';

const raw = fs.readFileSync(0, 'utf8');
try {
  const db = openDb();
  recordHookEvent(db, raw);
  db.close();
} catch (e) {
  try { fs.appendFileSync(path.join(path.dirname(DEFAULT_DB), 'hook-errors.log'), `${new Date().toISOString()} ${(e as Error).stack}\n${raw.slice(0, 500)}\n`); } catch {}
}
process.exit(0);
