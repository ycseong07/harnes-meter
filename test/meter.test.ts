import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { ingestTranscript } from '../src/ingest.ts';
import { recordHookEvent, snapshotConfig } from '../src/hooks.ts';
import { ingestOtlp } from '../src/otlp.ts';
import { sessionSummary, attribution, compareConfigs, stats, callCost, loadPrices, transcriptMetrics, latency, percentile } from '../src/analysis.ts';

const FX = path.join(import.meta.dirname, 'fixtures');
const PROBE_SID = '830b9acf-7f07-4bc9-af71-daedf8599ef1';
const PROBE = path.join(FX, 'probe', `${PROBE_SID}.jsonl`);
const COMPACT_SID = 'd464d627-3c7f-412e-aa24-938e1103e3ac';
const lines = (f: string) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);

function probeDb() {
  const db = openDb(':memory:');
  ingestTranscript(db, PROBE);
  for (const l of lines(path.join(FX, 'probe', 'otlp.ndjson'))) { const x = JSON.parse(l); ingestOtlp(db, x.path, JSON.parse(x.body)); }
  for (const l of lines(path.join(FX, 'probe', 'hooks.ndjson'))) recordHookEvent(db, l, {}, '/nonexistent');
  return db;
}

// Hand-counted from the raw jsonl (one row per unique requestId; see docs/SCHEMA.md §1.3)
const PROBE_CALLS: Record<string, [number, number, number, number, string | null]> = {
  // requestId: [input, output, cache_creation, cache_read, agent]
  req_011Cgm8v1Zn78zCFVUDPMifQ: [2, 245, 28635, 13435, null],
  req_011Cgm8vBkTRW7Da3h8czkrS: [2, 210, 276, 42070, null],
  req_011Cgm8vKeiK8t3pHCd8t1u1: [2, 144, 674, 42346, null],
  req_011Cgm8vjdcD1bYZ7FtTULQG: [4, 187, 642, 43020, null],
  req_011Cgm8vLJA4s55iUry7sbJd: [2, 404, 24099, 0, 'adfdb8eecdb0d3698'],
  req_011Cgm8vXqCGWgmPdMWubkMw: [2, 421, 3592, 24099, 'adfdb8eecdb0d3698'],
};

test('golden: one api_calls row per requestId with the 4 token types (11 assistant records -> 6 calls)', () => {
  const db = probeDb();
  const rows = db.prepare('SELECT * FROM api_calls').all() as any[];
  assert.equal(rows.length, 6);
  for (const r of rows) {
    const [i, o, cc, cr, agent] = PROBE_CALLS[r.request_id];
    assert.deepEqual([r.input_tokens, r.output_tokens, r.cache_creation_tokens, r.cache_read_tokens, r.agent_id], [i, o, cc, cr, agent], r.request_id);
  }
});

test('golden: totals match the external `claude -p` result (modelUsage + total_cost_usd)', () => {
  const ref = JSON.parse(fs.readFileSync(path.join(FX, 'probe', 'claude-p-result.json'), 'utf8'));
  const mu = ref.modelUsage['claude-haiku-5-5'];
  const s = sessionSummary(probeDb(), PROBE_SID)!;
  assert.deepEqual([s.totals.input, s.totals.output, s.totals.cache_read, s.totals.cache_creation],
    [mu.inputTokens, mu.outputTokens, mu.cacheReadInputTokens, mu.cacheCreationInputTokens]);
  assert.ok(Math.abs(s.totals.cost_usd_est - ref.total_cost_usd) < 1e-9, `${s.totals.cost_usd_est} vs ${ref.total_cost_usd}`);
  assert.equal(s.totals.cache_hit_rate, 164970 / (14 + 57918 + 164970));
});

test('subagent tokens roll up into the parent turn; hook stream yields the activity', () => {
  const s = sessionSummary(probeDb(), PROBE_SID)!;
  const t0 = s.turns[0];
  assert.equal(t0.prompt_id, '0324dadc-3356-49f1-8285-34a31243a79e');
  assert.equal(t0.main.calls, 3);
  assert.equal(t0.subagents.calls, 2);
  assert.equal(t0.subagents.output, 404 + 421);
  assert.deepEqual(t0.activity!.agents, ['Explore']);
  assert.ok(t0.activity!.tools.Bash >= 1);
  assert.equal(s.unassigned_calls, 0);
  assert.equal(s.hook_events.SessionStart, 1);
});

test('cross-validation: transcript vs OTel per request_id and metric sums', () => {
  const v = sessionSummary(probeDb(), PROBE_SID)!.validation.otel!;
  assert.equal(v.match_rate, 1);
  assert.equal(v.cost_error_pct, 0);
  for (const m of v.metric_sums) assert.equal(m.otel_metric, m.transcript, m.type);
});

test('attribution invariants: harness + conversation = prompt; tools/system use the read budget on call 1', () => {
  const db = probeDb();
  const a = attribution(db, PROBE_SID);
  for (const c of a.per_call) assert.equal(c.harness_tokens + c.conversation_tokens, c.prompt_tokens);
  const first = a.per_call[0];
  assert.equal(first.prompt_tokens, 2 + 28635 + 13435);
  const readUsed = a.elements.reduce((s, e) => s + e.read_tokens, 0);
  assert.ok(readUsed > 0);
  assert.ok(a.fixed_overhead!.by_kind.some(k => k.kind === 'skill_listing'));
  // measured count_tokens replaces the estimate
  const skill = db.prepare("SELECT content_sha FROM harness_elements WHERE kind='skill_listing' LIMIT 1").get() as any;
  db.prepare('INSERT INTO token_counts VALUES (?,?,?,?,?)').run(skill.content_sha, 'claude-haiku-5-5', 1234, 'count_tokens', '');
  const e = attribution(db, PROBE_SID).elements.find(x => x.kind === 'skill_listing')!;
  assert.equal(e.tokens, 1234);
  assert.equal(e.method, 'count_tokens');
});

test('re-ingest is idempotent; bad JSON and unknown fields are counted, raw kept', () => {
  const db = probeDb();
  ingestTranscript(db, PROBE);
  assert.equal((db.prepare('SELECT count(*) n FROM api_calls').get() as any).n, 6);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-'));
  const f = path.join(dir, 'x.jsonl');
  const src = lines(PROBE);
  const a = JSON.parse(src.find(l => l.includes('"type":"assistant"'))!);
  fs.writeFileSync(f, [src[0], '{not json', JSON.stringify({ ...a, brandNewField: 1 }), JSON.stringify({ type: 'mystery-record' })].join('\n'));
  const db2 = openDb(':memory:');
  ingestTranscript(db2, f);
  ingestTranscript(db2, f);
  const s = db2.prepare('SELECT * FROM sessions').get() as any;
  assert.deepEqual([s.lines_total, s.lines_bad_json, s.records_unknown_type], [4, 1, 1]);
  const u = db2.prepare("SELECT count FROM unknown_fields WHERE field='brandNewField'").get() as any;
  assert.equal(u.count, 1);
  assert.equal((db2.prepare('SELECT raw FROM transcript_records WHERE parse_ok=0').get() as any).raw, '{not json');
});

test('compaction turn is flagged (real excerpt, manual /compact)', () => {
  const db = openDb(':memory:');
  ingestTranscript(db, path.join(FX, 'compaction', `${COMPACT_SID}.jsonl`));
  const s = sessionSummary(db, COMPACT_SID)!;
  const flagged = s.turns.filter(t => t.compaction);
  assert.deepEqual(flagged.map(t => [t.prompt_id.slice(0, 8), t.compaction_pre_tokens]), [['1eb29c41', 115870]]);
  assert.equal(s.totals.calls, 16);
  const after = s.turns.find(t => t.prompt_id.startsWith('3599aeb0'))!;
  assert.equal(after.total.calls, 4);
  assert.equal(after.total.cache_read, 44730 + 82200 + 83371 + 96072);
});

test('price history: cost is recomputed from the price effective at call time; haiku >100K tier', () => {
  const db = openDb(':memory:');
  const call = { model: 'claude-opus-5-5', ts: '2026-11-01T00:00:00Z', input_tokens: 1_000_000, output_tokens: 0, cache_creation_tokens: 0, cache_creation_5m: null, cache_creation_1h: null, cache_read_tokens: 0 };
  assert.equal(callCost(call, loadPrices(db))!.total, 4);
  db.prepare("INSERT INTO prices VALUES ('claude-opus-5-5','2026-12-01',0,3,15,3.75,6,0.15,'test')").run();
  assert.equal(callCost(call, loadPrices(db))!.total, 4);
  assert.equal(callCost({ ...call, ts: '2026-12-02T00:00:00Z' }, loadPrices(db))!.total, 3);
  const h = { ...call, model: 'claude-haiku-5-5', input_tokens: 200_000 };
  assert.ok(Math.abs(callCost(h, loadPrices(db))!.total - 0.1) < 1e-12); // 200K × $0.50/M
  assert.equal(callCost({ ...call, model: 'unknown-model' }, loadPrices(db)), null);
});

test('golden: duration, tool calls, TTFT/TPOT from probe (main + subagent, OTel api_request)', () => {
  const db = probeDb();
  const t = transcriptMetrics(db, PROBE_SID);
  assert.equal(t.duration_s, 13.452); // 05:39:46.202 .. 05:39:59.654 across main + subagent files
  assert.deepEqual([t.tool_calls, t.tool_errors, t.tool_calls_invalid, t.tool_call_validity], [4, 0, 0, 1]);
  const l = latency(db, PROBE_SID)!;
  assert.equal(l.otel_calls, 6);
  assert.deepEqual(l.ttft_ms, { median: (670 + 800) / 2, p95: 991 }); // ttft_ms: 991 654 806 800 670 585
  assert.equal(l.tpot_ms.p95, (2412 - 991) / (245 - 1));
  assert.equal(latency(openDb(':memory:'), PROBE_SID), null);
});

test('tool call validity counts InputValidationError results only; execution errors are tool_errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-'));
  const f = path.join(dir, 'v.jsonl');
  const rec = (type: string, content: any[]) => JSON.stringify({ type, sessionId: 'v1', timestamp: '2026-11-06T00:00:00Z', message: { role: type, content } });
  fs.writeFileSync(f, [
    rec('assistant', [{ type: 'tool_use', id: 'a', name: 'Read', input: {} }, { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'false' } }]),
    rec('assistant', [{ type: 'tool_use', id: 'c', name: 'Bash', input: { command: 'ls' } }]),
    // format captured from a real Claude Code session (Read without file_path)
    rec('user', [{ type: 'tool_result', tool_use_id: 'a', is_error: true, content: '<tool_use_error>InputValidationError: Read failed due to the following issue:\nThe required parameter `file_path` is missing</tool_use_error>' }]),
    rec('user', [{ type: 'tool_result', tool_use_id: 'b', is_error: true, content: [{ type: 'text', text: 'Exit code 1' }] }]),
    rec('user', [{ type: 'tool_result', tool_use_id: 'c', content: 'ok' }]),
  ].join('\n'));
  const db = openDb(':memory:');
  ingestTranscript(db, f);
  const t = transcriptMetrics(db, 'v1');
  assert.deepEqual([t.tool_calls, t.tool_errors, t.tool_calls_invalid, t.tool_call_validity], [3, 2, 1, 2 / 3]);
});

test('percentile: nearest rank', () => {
  assert.equal(percentile([5, 1, 4, 2, 3], 0.95), 5);
  assert.equal(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 0.95), 19);
  assert.equal(percentile([], 0.95), null);
});

test('stats: mean/median/sample variance/95% t-interval', () => {
  const s = stats([1, 2, 3, 4]);
  assert.equal(s.mean, 2.5); assert.equal(s.median, 2.5);
  assert.ok(Math.abs(s.variance! - 5 / 3) < 1e-12);
  const half = 3.182 * Math.sqrt(5 / 3) / 2;
  assert.ok(Math.abs(s.ci95![0] - (2.5 - half)) < 1e-9);
  assert.equal(stats([7]).ci95, null);
});

test('config hash: stable, cwd-independent, changes with CLAUDE.md', () => {
  const db = openDb(':memory:');
  const mk = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-')); fs.mkdirSync(path.join(d, '.claude', 'skills', 's1'), { recursive: true }); fs.writeFileSync(path.join(d, '.claude', 'skills', 's1', 'SKILL.md'), 'x'); fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'rules'); return d; };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-home-'));
  const a = mk(), b = mk();
  assert.equal(snapshotConfig(db, a, home), snapshotConfig(db, b, home));
  fs.writeFileSync(path.join(b, 'CLAUDE.md'), 'rules v2');
  assert.notEqual(snapshotConfig(db, a, home), snapshotConfig(db, b, home));
});

test('experiment table: runs registered from env at SessionStart group by task + config', () => {
  const db = probeDb();
  const ss = lines(path.join(FX, 'probe', 'hooks.ndjson')).find(l => l.includes('"SessionStart"'))!;
  recordHookEvent(db, ss, { HARNESS_TASK_ID: 't1', HARNESS_RUN_ID: 'r1' }, '/nonexistent');
  const g = compareConfigs(db, 't1').groups;
  assert.equal(g.length, 1);
  assert.equal(g[0].runs[0].run_id, 'r1');
  assert.equal(g[0].stats.cost_usd_est.n, 1);
});
