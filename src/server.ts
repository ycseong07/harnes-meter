#!/usr/bin/env node
// MCP server (stdio). Tools: record_event, get_session_summary, compare_configs, export_json, start_dashboard.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { openDb, DEFAULT_DB } from './db.ts';
import { ingestTranscript, findTranscripts } from './ingest.ts';
import { recordHookEvent } from './hooks.ts';
import { sessionSummary, attribution, compareConfigs } from './analysis.ts';
import { startHttp } from './http.ts';

const db = openDb();
const json = (x: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(x, null, 1) }] });
const latestSession = () => (db.prepare('SELECT session_id FROM sessions ORDER BY last_ts DESC LIMIT 1').get() as any)?.session_id;
const refresh = (sid: string) => { // pull in transcript lines written since the last hook
  const p = (db.prepare('SELECT transcript_path FROM sessions WHERE session_id=?').get(sid) as any)?.transcript_path;
  if (p && fs.existsSync(p)) ingestTranscript(db, p);
};
const summaryWithAttribution = (sid: string) => {
  refresh(sid);
  const s = sessionSummary(db, sid);
  if (!s) return null;
  const { per_call, ...a } = attribution(db, sid);
  return { ...s, attribution: a };
};

const server = new McpServer({ name: 'harness-meter', version: '0.1.0' });

server.registerTool('record_event', {
  description: 'Record a measurement event. kind=hook: a Claude Code hook stdin payload (stored verbatim). kind=run: tag a session as an experiment run {session_id, task_id, run_id?, label?}. kind=transcript: ingest a transcript {path} or all of ~/.claude/projects {all:true}.',
  inputSchema: { kind: z.enum(['hook', 'run', 'transcript']), payload: z.record(z.string(), z.any()) },
}, async ({ kind, payload }) => {
  if (kind === 'hook') { recordHookEvent(db, JSON.stringify(payload)); return json({ ok: true }); }
  if (kind === 'run') {
    if (!payload.session_id || !payload.task_id) throw new Error('run needs session_id and task_id');
    db.prepare('INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?)').run(payload.session_id, payload.run_id ?? payload.session_id, payload.task_id, payload.label ?? null, new Date().toISOString());
    return json({ ok: true });
  }
  const files = payload.all ? findTranscripts(path.join(os.homedir(), '.claude', 'projects')) : [String(payload.path)];
  const results = files.map(f => { try { return ingestTranscript(db, f); } catch (e) { return { file: f, error: String(e) }; } });
  return json({ ingested: results.length, errors: results.filter((r: any) => r.error), sample: results.slice(0, 5) });
});

server.registerTool('get_session_summary', {
  description: 'Per-session measurement: tokens by type (input/output/cache_creation/cache_read), cache hit rate, ESTIMATED cost, per-turn rollup incl. subagents, compaction flags, hook-derived activity (skills/agents/MCP tools), fixed overhead + attribution, duration, tool call validity (InputValidationError), TTFT/TPOT (OTel), parser health and OTel cross-check. Defaults to the most recent session.',
  inputSchema: { session_id: z.string().optional(), include_turns: z.boolean().optional() },
}, async ({ session_id, include_turns }) => {
  const sid = session_id ?? latestSession();
  const s = sid && summaryWithAttribution(sid);
  if (!s) throw new Error(`unknown session ${sid}`);
  return json(include_turns === false ? { ...s, turns: `${s.turns.length} turns (omitted)` } : s);
});

server.registerTool('compare_configs', {
  description: 'Experiment table: runs of the same task grouped by config_hash with n/mean/median/p95/variance/stdev/95% CI for cost (ESTIMATED), tokens, cache hit rate, fixed overhead, duration (P95 completion time), tool call validity, median TTFT/TPOT. Runs are tagged via HARNESS_TASK_ID/HARNESS_RUN_ID env at launch or record_event kind=run.',
  inputSchema: { task_id: z.string().optional() },
}, async ({ task_id }) => json(compareConfigs(db, task_id)));

server.registerTool('export_json', {
  description: 'Write a JSON export (a view over SQLite) of one session summary or one task comparison. Returns the file path.',
  inputSchema: { session_id: z.string().optional(), task_id: z.string().optional(), out_path: z.string().optional() },
}, async ({ session_id, task_id, out_path }) => {
  const data = task_id ? compareConfigs(db, task_id) : summaryWithAttribution(session_id ?? latestSession());
  if (!data) throw new Error('nothing to export');
  const out = out_path ?? path.join(path.dirname(DEFAULT_DB), 'exports', `${task_id ?? session_id ?? 'latest'}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ exported_at: new Date().toISOString(), cost_note: 'all costs are ESTIMATES', data }, null, 1));
  return json({ path: out });
});

server.registerTool('start_dashboard', {
  description: 'Start (or locate) the localhost dashboard + JSON API + OTLP receiver. Returns its URL.',
  inputSchema: { port: z.number().int().optional() },
}, async ({ port }) => json(await startHttp(db, port)));

await startHttp(db).catch(() => {}); // keep the OTLP endpoint up while any session has this server
await server.connect(new StdioServerTransport());
