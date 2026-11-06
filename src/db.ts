import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_DB = process.env.HARNESS_METER_DB ?? path.join(os.homedir(), '.harness-meter', 'meter.db');

const SCHEMA = `
-- Layer 1: events (append-only raw)
CREATE TABLE IF NOT EXISTS hook_events(
  id INTEGER PRIMARY KEY, received_at TEXT NOT NULL, session_id TEXT, event TEXT, prompt_id TEXT,
  tool_name TEXT, tool_use_id TEXT, agent_id TEXT, raw TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS hook_events_session ON hook_events(session_id);
CREATE TABLE IF NOT EXISTS transcript_records(
  file TEXT NOT NULL, line_no INTEGER NOT NULL, session_id TEXT, agent_id TEXT, type TEXT,
  parse_ok INTEGER NOT NULL, raw TEXT NOT NULL, PRIMARY KEY(file, line_no));
CREATE TABLE IF NOT EXISTS otel_api_requests(
  request_id TEXT PRIMARY KEY, session_id TEXT, prompt_id TEXT, model TEXT, query_source TEXT, agent_name TEXT,
  input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER,
  cache_creation_5m INTEGER, cache_creation_1h INTEGER, cost_usd REAL, ts TEXT, raw TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS otel_metric_points(
  id INTEGER PRIMARY KEY, received_at TEXT, session_id TEXT, name TEXT, token_type TEXT, model TEXT,
  query_source TEXT, value REAL, start_ns TEXT, end_ns TEXT, temporality INTEGER, raw TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS otel_metric_session ON otel_metric_points(session_id);

-- Config snapshots (content-addressed)
CREATE TABLE IF NOT EXISTS blobs(sha TEXT PRIMARY KEY, content TEXT NOT NULL); -- config files + harness element text
CREATE TABLE IF NOT EXISTS config_snapshots(config_hash TEXT PRIMARY KEY, manifest TEXT NOT NULL, created_at TEXT);
CREATE TABLE IF NOT EXISTS session_configs(session_id TEXT PRIMARY KEY, config_hash TEXT, cwd TEXT, captured_at TEXT);
CREATE TABLE IF NOT EXISTS runs(session_id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, label TEXT, created_at TEXT);

-- Layer 2: one row per API call (dedup key = requestId)
CREATE TABLE IF NOT EXISTS api_calls(
  request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, agent_id TEXT, prompt_id TEXT, ts TEXT, model TEXT,
  query_source TEXT, shape_hash TEXT,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
  cache_creation_tokens INTEGER NOT NULL, cache_creation_5m INTEGER, cache_creation_1h INTEGER,
  cache_read_tokens INTEGER NOT NULL, thinking_tokens INTEGER, attribution TEXT, raw_usage TEXT);
CREATE INDEX IF NOT EXISTS api_calls_session ON api_calls(session_id, ts);

-- Layer 3: turns / sessions
CREATE TABLE IF NOT EXISTS turns(
  session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, idx INTEGER, started_at TEXT, is_meta INTEGER,
  prompt_preview TEXT, compaction INTEGER DEFAULT 0, compaction_trigger TEXT, compaction_pre_tokens INTEGER,
  PRIMARY KEY(session_id, prompt_id));
CREATE TABLE IF NOT EXISTS sessions(
  session_id TEXT PRIMARY KEY, transcript_path TEXT, cwd TEXT, version TEXT, first_ts TEXT, last_ts TEXT,
  lines_total INTEGER, lines_bad_json INTEGER, records_unknown_type INTEGER, assistant_missing_usage INTEGER,
  ingested_at TEXT);
CREATE TABLE IF NOT EXISTS unknown_fields(record_type TEXT, field TEXT, count INTEGER, first_session TEXT,
  PRIMARY KEY(record_type, field));
CREATE TABLE IF NOT EXISTS shapes(shape_hash TEXT PRIMARY KEY, shape TEXT NOT NULL);
-- Harness elements found in a session (fixed overhead + attribution input)
CREATE TABLE IF NOT EXISTS harness_elements(
  session_id TEXT, scope TEXT, element_id TEXT, kind TEXT, name TEXT, chars INTEGER,
  first_ts TEXT, until_ts TEXT, content_sha TEXT,
  PRIMARY KEY(session_id, scope, element_id, first_ts));
-- count_tokens results (official measurement) keyed by content, per model tokenizer
CREATE TABLE IF NOT EXISTS token_counts(content_sha TEXT, model TEXT, tokens INTEGER, method TEXT, measured_at TEXT,
  PRIMARY KEY(content_sha, model));

-- Price history (USD per million tokens). Cost is always computed at query time => recomputable.
CREATE TABLE IF NOT EXISTS prices(
  model TEXT, effective_from TEXT, min_prompt_tokens INTEGER DEFAULT 0,
  input REAL, output REAL, cache_write_5m REAL, cache_write_1h REAL, cache_read REAL, source TEXT,
  PRIMARY KEY(model, effective_from, min_prompt_tokens));
`;

// Source: claude-api skill model table (cached 2026-10-06). Cache multipliers: 5m write 1.25x, 1h write 2x.
// haiku-5-5 short-context rates verified exactly against OTel cost_usd (test/fixtures/probe).
const SEED_SRC = 'claude-api skill (cached 2026-10-06)';
const SEED_PRICES: [string, number, number, number, number, number, number, string][] = [
  // model, min_prompt_tokens, input, output, write5m, write1h, read, source
  ['claude-fable-5-1', 0, 10, 50, 12.5, 20, 0.25, SEED_SRC],
  ['claude-fable-5', 0, 10, 50, 12.5, 20, 1, SEED_SRC],
  ['claude-opus-5-5', 0, 4, 20, 5, 8, 0.2, SEED_SRC],
  ['claude-opus-5', 0, 5, 25, 6.25, 10, 0.5, SEED_SRC],
  ['claude-sonnet-5-5', 0, 2, 10, 2.5, 4, 0.2, SEED_SRC],
  ['claude-haiku-5-5', 0, 0.1, 0.5, 0.125, 0.2, 0.01, SEED_SRC],
  // >100K prompt tier: base rates from skill; cache rates assume the same multipliers (확인 필요)
  ['claude-haiku-5-5', 100_001, 0.5, 2.5, 0.625, 1, 0.05, SEED_SRC + '; cache rates assumed (확인 필요)'],
  ['claude-haiku-4-5', 0, 1, 5, 1.25, 2, 0.1, SEED_SRC],
  // older models seen in real transcripts; cache read assumed 0.1x base (skill gives no model-specific read price)
  ['claude-opus-4-8', 0, 5, 25, 6.25, 10, 0.5, SEED_SRC],
  ['claude-opus-4-7', 0, 5, 25, 6.25, 10, 0.5, SEED_SRC],
  ['claude-opus-4-6', 0, 5, 25, 6.25, 10, 0.5, SEED_SRC],
  ['claude-sonnet-5', 0, 2, 10, 2.5, 4, 0.2, SEED_SRC],
  ['claude-sonnet-4-6', 0, 3, 15, 3.75, 6, 0.3, SEED_SRC],
];

export type DB = DatabaseSync;

export function openDb(file = DEFAULT_DB): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;'); // hooks write concurrently with the MCP server
  db.exec(SCHEMA);
  const ins = db.prepare('INSERT OR IGNORE INTO prices VALUES (?,?,?,?,?,?,?,?,?)');
  for (const [m, min, i, o, w5, w1, r, s] of SEED_PRICES) ins.run(m, '1970-01-01', min, i, o, w5, w1, r, s);
  return db;
}

/** `claude-haiku-4-5-20251001` -> `claude-haiku-4-5` */
export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export const normModel = (m: string | null | undefined) => (m ?? '').replace(/-\d{8}$/, '');
