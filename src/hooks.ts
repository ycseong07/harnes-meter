// Hook stdin payloads are stored verbatim (append-only). Field names verified against Claude Code 2.1.319 (docs/SCHEMA.md §2).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type DB, sha256 as sha } from './db.ts';
import { ingestTranscript } from './ingest.ts';

const INGEST_ON = new Set(['Stop', 'SubagentStop', 'PreCompact', 'SessionEnd']);

export function recordHookEvent(db: DB, raw: string, env: NodeJS.ProcessEnv = process.env, home = os.homedir()) {
  let p: any = null;
  try { p = JSON.parse(raw); } catch { /* still stored raw below */ }
  db.prepare('INSERT INTO hook_events(received_at,session_id,event,prompt_id,tool_name,tool_use_id,agent_id,raw) VALUES (?,?,?,?,?,?,?,?)')
    .run(new Date().toISOString(), p?.session_id ?? null, p?.hook_event_name ?? null, p?.prompt_id ?? null,
      p?.tool_name ?? null, p?.tool_use_id ?? null, p?.agent_id ?? null, raw);
  if (!p) return;

  if (p.hook_event_name === 'SessionStart') {
    const hash = snapshotConfig(db, p.cwd ?? process.cwd(), home);
    db.prepare('INSERT OR REPLACE INTO session_configs VALUES (?,?,?,?)').run(p.session_id, hash, p.cwd ?? null, new Date().toISOString());
    // Experiment keys come from the launching environment: HARNESS_TASK_ID=... HARNESS_RUN_ID=... claude ...
    if (env.HARNESS_TASK_ID || env.HARNESS_RUN_ID)
      db.prepare('INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?)').run(p.session_id, env.HARNESS_RUN_ID ?? p.session_id,
        env.HARNESS_TASK_ID ?? null, env.HARNESS_RUN_LABEL ?? null, new Date().toISOString());
  }
  if (INGEST_ON.has(p.hook_event_name) && p.transcript_path && fs.existsSync(p.transcript_path))
    ingestTranscript(db, p.transcript_path);
}

/** Files that define the harness. Labels are cwd-independent so identical configs in different dirs hash equal. */
export function configFiles(cwd: string, home = os.homedir()): [label: string, file: string][] {
  const u = path.join(home, '.claude'), p = path.join(cwd, '.claude');
  const out: [string, string][] = [
    ['user:settings.json', path.join(u, 'settings.json')],
    ['user:CLAUDE.md', path.join(u, 'CLAUDE.md')],
    ['user:plugins/installed_plugins.json', path.join(u, 'plugins', 'installed_plugins.json')],
    ['project:.claude/settings.json', path.join(p, 'settings.json')],
    ['local:.claude/settings.local.json', path.join(p, 'settings.local.json')],
    ['project:CLAUDE.md', path.join(cwd, 'CLAUDE.md')],
    ['project:.claude/CLAUDE.md', path.join(p, 'CLAUDE.md')],
    ['local:CLAUDE.local.md', path.join(cwd, 'CLAUDE.local.md')],
    ['project:.mcp.json', path.join(cwd, '.mcp.json')],
  ];
  for (const [scope, base] of [['user', u], ['project', p]] as const) {
    for (const f of walk(path.join(base, 'skills'), 4)) if (path.basename(f) === 'SKILL.md') out.push([`${scope}:skills/${path.relative(path.join(base, 'skills'), f)}`, f]);
    for (const f of walk(path.join(base, 'agents'), 2)) if (f.endsWith('.md')) out.push([`${scope}:agents/${path.relative(path.join(base, 'agents'), f)}`, f]);
  }
  return out.filter(([, f]) => fs.existsSync(f) && fs.statSync(f).isFile());
}

export function snapshotConfig(db: DB, cwd: string, home = os.homedir()): string {
  const manifest = configFiles(cwd, home).map(([label, f]) => {
    const content = fs.readFileSync(f, 'utf8');
    const h = sha(content);
    db.prepare('INSERT OR IGNORE INTO blobs VALUES (?,?)').run(h, content);
    return [label, h] as [string, string];
  }).sort((a, b) => a[0].localeCompare(b[0]));
  const configHash = sha(JSON.stringify(manifest)).slice(0, 16);
  db.prepare('INSERT OR IGNORE INTO config_snapshots VALUES (?,?,?)').run(configHash, JSON.stringify(manifest), new Date().toISOString());
  return configHash;
}

function walk(dir: string, depth: number): string[] {
  if (depth < 0 || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => {
    const f = path.join(dir, d.name);
    // follow symlinked skill dirs (common for shared skills)
    const isDir = d.isDirectory() || (d.isSymbolicLink() && fs.statSync(f, { throwIfNoEntry: false })?.isDirectory());
    return isDir ? walk(f, depth - 1) : [f];
  });
}
