// Read-side: cost (ESTIMATED), turn rollup, fixed overhead + attribution, cross-validation, experiment stats.
// Rules are specified in docs/DESIGN.md; section ids (C1, A1..A6, V1..) are referenced inline.
import type { DB } from './db.ts';
import { sha256 } from './db.ts';

export const CHARS_PER_TOKEN = 3.5; // A2: estimate only, superseded by token_counts (count_tokens) when present
const COST_NOTE = 'ESTIMATED: list-price × tokens from transcript; not a bill';

type Row = Record<string, any>;
type Price = { model: string; effective_from: string; min_prompt_tokens: number; input: number; output: number; cache_write_5m: number; cache_write_1h: number; cache_read: number };
export type Cost = { input: number; cache_write: number; cache_read: number; output: number; total: number };

export const promptTokens = (c: Row) => c.input_tokens + c.cache_creation_tokens + c.cache_read_tokens;

export function loadPrices(db: DB): Price[] {
  return db.prepare('SELECT * FROM prices ORDER BY effective_from DESC, min_prompt_tokens DESC').all() as Price[];
}
/** C1: latest price row effective at call time, highest prompt-size tier the call qualifies for. */
export function priceFor(prices: Price[], model: string, ts: string | null, prompt: number): Price | null {
  return prices.find(p => p.model === model && p.effective_from <= (ts ?? '9999') && prompt >= p.min_prompt_tokens) ?? null;
}
export function callCost(c: Row, prices: Price[]): Cost | null {
  const p = priceFor(prices, c.model, c.ts, promptTokens(c));
  if (!p) return null;
  let w5 = c.cache_creation_5m, w1 = c.cache_creation_1h;
  if (w5 == null && w1 == null) { w5 = c.cache_creation_tokens; w1 = 0; } // C2: no TTL split recorded -> 5m (확인 필요 for old transcripts)
  else { w5 = (w5 ?? 0) + (c.cache_creation_tokens - (w5 ?? 0) - (w1 ?? 0)); w1 = w1 ?? 0; }
  const k = {
    input: c.input_tokens * p.input / 1e6,
    cache_write: (w5 * p.cache_write_5m + w1 * p.cache_write_1h) / 1e6,
    cache_read: c.cache_read_tokens * p.cache_read / 1e6,
    output: c.output_tokens * p.output / 1e6,
  };
  return { ...k, total: k.input + k.cache_write + k.cache_read + k.output };
}

/** Cache hit rate = cache_read / (input + cache_creation + cache_read). */
export function agg(calls: Row[], prices: Price[]) {
  const t = { calls: calls.length, input: 0, output: 0, cache_creation: 0, cache_read: 0, cost_usd_est: 0, unpriced_calls: 0, cache_hit_rate: 0 };
  for (const c of calls) {
    t.input += c.input_tokens; t.output += c.output_tokens; t.cache_creation += c.cache_creation_tokens; t.cache_read += c.cache_read_tokens;
    const k = callCost(c, prices);
    if (k) t.cost_usd_est += k.total; else t.unpriced_calls++;
  }
  const p = t.input + t.cache_creation + t.cache_read;
  t.cache_hit_rate = p ? t.cache_read / p : 0;
  return t;
}

const calls = (db: DB, sid: string) => db.prepare('SELECT * FROM api_calls WHERE session_id=? ORDER BY ts, request_id').all(sid) as Row[];

// ---------- Fixed overhead & attribution ----------
type Elem = { key: string; kind: string; name: string; scope: string; chars: number; sha: string; content?: string; tool?: any; shape?: string; first_ts?: string; until_ts?: string | null };

export function shapeElements(db: DB, shapeHash: string): Elem[] {
  const row = db.prepare('SELECT shape FROM shapes WHERE shape_hash=?').get(shapeHash) as Row | undefined;
  if (!row) return [];
  const s = JSON.parse(row.shape);
  const out: Elem[] = [];
  // render order is tools -> system -> messages (prefix order matters for A4)
  const mcp = new Map<string, any[]>();
  for (const t of s.tools ?? []) {
    const m = /^mcp__(.+?)__/.exec(t.name ?? '');
    if (m) mcp.set(m[1], [...(mcp.get(m[1]) ?? []), t]);
    else { const c = JSON.stringify(t); out.push({ key: `tool:${t.name}`, kind: 'tool_def', name: t.name, scope: '*', chars: c.length, sha: sha256(c), content: c, tool: [t], shape: shapeHash }); }
  }
  for (const [srv, ts] of mcp) { const c = JSON.stringify(ts); out.push({ key: `mcp:${srv}`, kind: 'mcp_tool_defs', name: `${srv} (${ts.length} tools)`, scope: '*', chars: c.length, sha: sha256(c), content: c, tool: ts, shape: shapeHash }); }
  (s.system ?? []).forEach((b: any, i: number) => {
    const c = b.text ?? JSON.stringify(b);
    out.push({ key: `system[${i}]`, kind: 'system_prompt', name: `system[${i}] ${c.slice(0, 40).replace(/\s+/g, ' ')}`, scope: '*', chars: c.length, sha: sha256(c), content: c, shape: shapeHash });
  });
  return out;
}

/**
 * A1-A6 (docs/DESIGN.md §4). For every API call, each harness element present in its prompt is assigned a token
 * range and billed by prefix position: tools/system and message elements already present in the previous call of
 * the same scope sit in the cached prefix (read budget first); newly injected ones bill cache-write, then input.
 */
export function attribution(db: DB, sid: string, prices = loadPrices(db)) {
  const cs = calls(db, sid);
  const counts = new Map((db.prepare('SELECT content_sha, model, tokens FROM token_counts').all() as Row[]).map(r => [`${r.content_sha}|${r.model}`, r.tokens]));
  const msgElems: Elem[] = (db.prepare('SELECT * FROM harness_elements WHERE session_id=? ORDER BY first_ts').all(sid) as Row[])
    .map(r => ({ key: `${r.element_id}@${r.first_ts}`, kind: r.kind, name: r.name, scope: r.scope, chars: r.chars, sha: r.content_sha, first_ts: r.first_ts, until_ts: r.until_ts }));
  const shapeCache = new Map<string, Elem[]>();
  const res = new Map<string, Row>();
  const prev = new Map<string, Set<string>>(); // scope -> keys present in previous call
  const perCall: Row[] = [];
  let firstMain: Row | null = null;

  for (const c of cs) {
    const scope = c.agent_id ?? 'main';
    const shapeEls = c.shape_hash ? (shapeCache.get(c.shape_hash) ?? (shapeCache.set(c.shape_hash, shapeElements(db, c.shape_hash)), shapeCache.get(c.shape_hash)!)) : [];
    const present = [...shapeEls, ...msgElems.filter(e => e.scope === scope && e.first_ts! < c.ts && (!e.until_ts || c.ts < e.until_ts))];
    const k = callCost(c, prices);
    const P = promptTokens(c);
    const rate = { // USD per token, per billing bucket of this call
      read: c.cache_read_tokens && k ? k.cache_read / c.cache_read_tokens : 0,
      write: c.cache_creation_tokens && k ? k.cache_write / c.cache_creation_tokens : 0,
      input: c.input_tokens && k ? k.input / c.input_tokens : 0,
    };
    const budget = { read: c.cache_read_tokens, write: c.cache_creation_tokens, input: c.input_tokens };
    const was = prev.get(scope) ?? new Set();
    let allocated = 0, overflow = 0;
    // A3: tools/system head the prompt (can hit a cross-session cache); message elements are prefix only once seen before
    const prefixEligible = (e: Elem) => e.scope === '*' || was.has(e.key);
    const order = [...present.filter(prefixEligible), ...present.filter(e => !prefixEligible(e))];
    for (const e of order) {
      const measured = counts.get(`${e.sha}|${c.model}`);
      const tokens = measured ?? Math.ceil(e.chars / CHARS_PER_TOKEN);
      const seq = prefixEligible(e) ? (['read', 'write', 'input'] as const) : (['write', 'input'] as const);
      let left = tokens;
      const r = res.get(e.key) ?? { element: e.key, kind: e.kind, name: e.name, scope: e.scope === '*' ? 'per-shape' : e.scope, tokens, method: measured != null ? 'count_tokens' : 'estimate(chars/3.5)', calls_present: 0, attributed_tokens: 0, read_tokens: 0, write_tokens: 0, input_tokens: 0, attributed_cost_usd_est: 0 };
      for (const b of seq) {
        const take = Math.min(left, budget[b]);
        budget[b] -= take; left -= take;
        r[`${b}_tokens`] += take; r.attributed_tokens += take; r.attributed_cost_usd_est += take * rate[b];
      }
      overflow += left; allocated += tokens - left;
      r.calls_present++;
      res.set(e.key, r);
    }
    prev.set(scope, new Set(present.map(e => e.key)));
    const row = { request_id: c.request_id, scope, ts: c.ts, prompt_tokens: P, harness_tokens: allocated, conversation_tokens: P - allocated, unallocatable_estimate_tokens: overflow, has_shape: !!c.shape_hash };
    perCall.push(row);
    if (scope === 'main' && !firstMain) firstMain = { ...row, cache_read_tokens: c.cache_read_tokens, cache_creation_tokens: c.cache_creation_tokens, elements: present.map(e => e.key) };
  }
  const elements = [...res.values()].sort((a, b) => b.attributed_cost_usd_est - a.attributed_cost_usd_est);
  // F1: fixed overhead = harness elements present in the first main-thread call
  const fixed = firstMain ? {
    estimated_tokens: firstMain.harness_tokens + firstMain.unallocatable_estimate_tokens,
    first_call_prompt_tokens_measured: firstMain.prompt_tokens,
    first_call_cache_read_tokens: firstMain.cache_read_tokens,
    by_kind: Object.entries(firstMain.elements.reduce((o: Row, key: string) => { const e = res.get(key)!; o[e.kind] = (o[e.kind] ?? 0) + e.tokens; return o; }, {})).map(([kind, tokens]) => ({ kind, tokens })),
    calls_without_shape: perCall.filter(r => !r.has_shape).length,
  } : null;
  return { cost_note: COST_NOTE, fixed_overhead: fixed, elements, per_call: perCall };
}

// ---------- Session summary ----------
export function hookActivity(db: DB, sid: string) {
  const rows = db.prepare('SELECT event, tool_name, prompt_id, raw FROM hook_events WHERE session_id=? ORDER BY id').all(sid) as Row[];
  const byPrompt = new Map<string, Row>();
  const events: Record<string, number> = {};
  for (const h of rows) {
    events[h.event] = (events[h.event] ?? 0) + 1;
    const a = byPrompt.get(h.prompt_id ?? '') ?? { skills: [], agents: [], mcp_tools: [], tools: {}, hooks: {}, compaction: null };
    a.hooks[h.event] = (a.hooks[h.event] ?? 0) + 1;
    if (h.event === 'PreToolUse') {
      const p = JSON.parse(h.raw);
      a.tools[h.tool_name] = (a.tools[h.tool_name] ?? 0) + 1;
      if (h.tool_name === 'Skill') a.skills.push(p.tool_input?.skill);
      if (h.tool_name === 'Agent' || h.tool_name === 'Task') a.agents.push(p.tool_input?.subagent_type ?? 'general-purpose');
      if (h.tool_name?.startsWith('mcp__')) a.mcp_tools.push(h.tool_name);
    }
    if (h.event === 'PreCompact') a.compaction = JSON.parse(h.raw).trigger ?? true;
    byPrompt.set(h.prompt_id ?? '', a);
  }
  return { events, byPrompt, hook_event_count: rows.length };
}

export function sessionSummary(db: DB, sid: string) {
  const s = db.prepare('SELECT * FROM sessions WHERE session_id=?').get(sid) as Row | undefined;
  if (!s) return null;
  const prices = loadPrices(db);
  const cs = calls(db, sid);
  const turns = db.prepare('SELECT * FROM turns WHERE session_id=? ORDER BY idx').all(sid) as Row[];
  const act = hookActivity(db, sid);
  const turnRows = turns.map(t => {
    const tc = cs.filter(c => c.prompt_id === t.prompt_id);
    return {
      idx: t.idx, prompt_id: t.prompt_id, started_at: t.started_at, is_meta: !!t.is_meta, prompt_preview: t.prompt_preview,
      compaction: !!t.compaction || !!act.byPrompt.get(t.prompt_id)?.compaction, compaction_pre_tokens: t.compaction_pre_tokens,
      main: agg(tc.filter(c => !c.agent_id), prices), subagents: agg(tc.filter(c => c.agent_id), prices), total: agg(tc, prices),
      activity: act.byPrompt.get(t.prompt_id) ?? null,
    };
  });
  const cfg = db.prepare('SELECT config_hash FROM session_configs WHERE session_id=?').get(sid) as Row | undefined;
  const run = db.prepare('SELECT run_id, task_id, label FROM runs WHERE session_id=?').get(sid) as Row | undefined;
  const byModel = Object.fromEntries([...new Set(cs.map(c => c.model))].map(m => [m, agg(cs.filter(c => c.model === m), prices)]));
  return {
    session_id: sid, cwd: s.cwd, version: s.version, first_ts: s.first_ts, last_ts: s.last_ts,
    config_hash: cfg?.config_hash ?? null, run: run ?? null, cost_note: COST_NOTE,
    totals: agg(cs, prices), main: agg(cs.filter(c => !c.agent_id), prices), subagents: agg(cs.filter(c => c.agent_id), prices), by_model: byModel,
    turns: turnRows, unassigned_calls: cs.filter(c => !c.prompt_id).length, compactions: turnRows.filter(t => t.compaction).length,
    hook_events: act.events, ...transcriptMetrics(db, sid), latency: latency(db, sid), validation: validation(db, sid, cs, prices),
  };
}

// ---------- Validation (V1 parse, V2 OTel cross-check) ----------
export function validation(db: DB, sid: string, cs = calls(db, sid), prices = loadPrices(db)) {
  const s = db.prepare('SELECT lines_total, lines_bad_json, records_unknown_type, assistant_missing_usage FROM sessions WHERE session_id=?').get(sid) as Row;
  const parse = { ...s, parse_failure_rate: s.lines_total ? (s.lines_bad_json + s.assistant_missing_usage) / s.lines_total : 0, unknown_type_rate: s.lines_total ? s.records_unknown_type / s.lines_total : 0 };
  const otel = db.prepare('SELECT * FROM otel_api_requests WHERE session_id=?').all(sid) as Row[];
  if (!otel.length) return { parse, otel: null };
  const byId = new Map(otel.map(o => [o.request_id, o]));
  const matched = cs.filter(c => byId.has(c.request_id));
  const eq = (c: Row, o: Row) => c.input_tokens === o.input_tokens && c.output_tokens === o.output_tokens && c.cache_read_tokens === o.cache_read_tokens && c.cache_creation_tokens === o.cache_creation_tokens;
  const exact = matched.filter(c => eq(c, byId.get(c.request_id)!));
  const est = matched.reduce((s, c) => s + (callCost(c, prices)?.total ?? 0), 0);
  const ref = matched.reduce((s, c) => s + (byId.get(c.request_id)!.cost_usd ?? 0), 0);
  // metrics: delta temporality (1) summed; cumulative (2) -> last value per series
  const pts = db.prepare(`SELECT token_type, model, query_source, temporality, value FROM otel_metric_points WHERE session_id=? AND name='claude_code.token.usage' ORDER BY id`).all(sid) as Row[];
  const sums: Record<string, number> = {}; const last: Record<string, number> = {};
  for (const p of pts) if (p.temporality === 2) last[`${p.token_type}|${p.model}|${p.query_source}`] = p.value; else sums[p.token_type] = (sums[p.token_type] ?? 0) + p.value;
  for (const [k, v] of Object.entries(last)) { const t = k.split('|')[0]; sums[t] = (sums[t] ?? 0) + v; }
  const t = agg(cs, prices);
  const transcriptByType: Record<string, number> = { input: t.input, output: t.output, cacheRead: t.cache_read, cacheCreation: t.cache_creation };
  return {
    parse,
    otel: {
      transcript_calls: cs.length, otel_requests: otel.length, matched: matched.length, exact_token_match: exact.length,
      match_rate: cs.length ? exact.length / cs.length : 0,
      transcript_only: cs.filter(c => !byId.has(c.request_id)).map(c => c.request_id),
      otel_only: otel.filter(o => !cs.some(c => c.request_id === o.request_id)).map(o => o.request_id),
      cost_est_usd: est, cost_claude_code_usd: ref, cost_error_pct: ref ? (est - ref) / ref * 100 : null,
      metric_sums: Object.keys(transcriptByType).map(k => ({ type: k, transcript: transcriptByType[k], otel_metric: sums[k] ?? null })),
    },
  };
}

// ---------- Reliability & latency (DESIGN §3) ----------
const contentText = (c: any): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => b?.text ?? '').join('\n') : '';

/** Duration (first..last transcript timestamp, main + subagents) and Tool Call Validity from stored raw records. */
export function transcriptMetrics(db: DB, sid: string) {
  const raws = db.prepare('SELECT raw FROM transcript_records WHERE session_id=? AND parse_ok=1').all(sid) as Row[];
  let min: string | null = null, max: string | null = null, errors = 0, invalid = 0;
  const uses = new Set<string>();
  for (const { raw } of raws) {
    const r = JSON.parse(raw);
    if (r.timestamp) { if (!min || r.timestamp < min) min = r.timestamp; if (!max || r.timestamp > max) max = r.timestamp; }
    const content = Array.isArray(r.message?.content) ? r.message.content : [];
    for (const b of content) {
      if (r.type === 'assistant' && b?.type === 'tool_use') uses.add(b.id); // one call spans several records -> dedup by id
      if (r.type === 'user' && b?.type === 'tool_result' && b.is_error) {
        errors++;
        // Claude Code rejects schema-invalid calls before running them: "<tool_use_error>InputValidationError: ..."
        if (contentText(b.content).includes('InputValidationError')) invalid++;
      }
    }
  }
  return {
    duration_s: min && max ? (Date.parse(max) - Date.parse(min)) / 1000 : null,
    tool_calls: uses.size, tool_errors: errors, tool_calls_invalid: invalid,
    tool_call_validity: uses.size ? (uses.size - invalid) / uses.size : null,
  };
}

/** TTFT and TPOT per API call from OTel api_request (ttft_ms, duration_ms). TPOT = (duration - ttft) / (output_tokens - 1). */
export function latency(db: DB, sid: string) {
  const rows = (db.prepare('SELECT raw FROM otel_api_requests WHERE session_id=?').all(sid) as Row[]).map(r => JSON.parse(r.raw));
  const ttft = rows.map(a => Number(a.ttft_ms)).filter(Number.isFinite);
  const tpot = rows.filter(a => Number(a.output_tokens) > 1 && Number.isFinite(Number(a.ttft_ms)) && Number.isFinite(Number(a.duration_ms)))
    .map(a => (Number(a.duration_ms) - Number(a.ttft_ms)) / (Number(a.output_tokens) - 1));
  if (!ttft.length) return null; // no OTel for this session
  return { otel_calls: rows.length, ttft_ms: { median: stats(ttft).median, p95: percentile(ttft, 0.95) }, tpot_ms: { median: stats(tpot).median, p95: percentile(tpot, 0.95) } };
}

// ---------- Experiments ----------
/** Nearest-rank percentile. */
export function percentile(xs: number[], p: number) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(p * s.length) - 1)];
}
const T95 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042];
export function stats(xs: number[]) {
  const n = xs.length;
  if (!n) return { n: 0, mean: null, median: null, p95: null, variance: null, stdev: null, ci95: null };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const s = [...xs].sort((a, b) => a - b);
  const median = n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
  const variance = n > 1 ? xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1) : null; // sample variance
  const stdev = variance == null ? null : Math.sqrt(variance);
  const half = stdev == null ? null : (T95[n - 2] ?? 1.96) * stdev / Math.sqrt(n); // shortcut: z for df>30
  return { n, mean, median, p95: percentile(xs, 0.95), variance, stdev, ci95: half == null ? null : [mean - half, mean + half] };
}

export function sessionMetrics(db: DB, sid: string, prices = loadPrices(db)) {
  const cs = calls(db, sid);
  const t = agg(cs, prices);
  const a = attribution(db, sid, prices);
  const turns = db.prepare('SELECT count(*) n, sum(compaction) c FROM turns WHERE session_id=?').get(sid) as Row;
  const tm = transcriptMetrics(db, sid), lat = latency(db, sid);
  return {
    cost_usd_est: t.cost_usd_est, total_tokens: t.input + t.output + t.cache_creation + t.cache_read, output_tokens: t.output,
    cache_hit_rate: t.cache_hit_rate, api_calls: t.calls, turns: turns.n, compactions: turns.c ?? 0,
    fixed_overhead_tokens_est: a.fixed_overhead?.estimated_tokens ?? null,
    first_call_prompt_tokens: a.fixed_overhead?.first_call_prompt_tokens_measured ?? null,
    first_call_cache_read_tokens: a.fixed_overhead?.first_call_cache_read_tokens ?? null,
    duration_s: tm.duration_s, tool_call_validity: tm.tool_call_validity,
    ttft_ms_median: lat?.ttft_ms.median ?? null, tpot_ms_median: lat?.tpot_ms.median ?? null,
  };
}

export function compareConfigs(db: DB, taskId?: string) {
  const prices = loadPrices(db);
  const rows = db.prepare(`SELECT r.session_id, r.run_id, r.task_id, r.label, sc.config_hash FROM runs r LEFT JOIN session_configs sc USING(session_id)
    WHERE (? IS NULL OR r.task_id = ?) ORDER BY r.created_at`).all(taskId ?? null, taskId ?? null) as Row[];
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    if (!db.prepare('SELECT 1 FROM sessions WHERE session_id=?').get(r.session_id)) continue; // not ingested yet
    const k = `${r.task_id}|${r.config_hash}`;
    groups.set(k, [...(groups.get(k) ?? []), { ...r, metrics: sessionMetrics(db, r.session_id, prices) }]);
  }
  return {
    cost_note: COST_NOTE,
    groups: [...groups.values()].map(runs => ({
      task_id: runs[0].task_id, config_hash: runs[0].config_hash, runs: runs.map(r => ({ run_id: r.run_id, session_id: r.session_id, label: r.label, ...r.metrics })),
      stats: Object.fromEntries(Object.keys(runs[0].metrics).map(m => [m, stats(runs.map(r => r.metrics[m]).filter((x: any) => x != null))])),
    })),
  };
}

export function listSessions(db: DB) {
  const prices = loadPrices(db);
  return (db.prepare(`SELECT s.session_id, s.cwd, s.first_ts, s.last_ts, sc.config_hash, r.task_id, r.run_id FROM sessions s
    LEFT JOIN session_configs sc USING(session_id) LEFT JOIN runs r USING(session_id) ORDER BY s.last_ts DESC`).all() as Row[])
    .map(s => ({ ...s, ...agg(calls(db, s.session_id), prices) }));
}

export function parserHealth(db: DB) {
  return {
    totals: db.prepare('SELECT sum(lines_total) lines, sum(lines_bad_json) bad_json, sum(records_unknown_type) unknown_type, sum(assistant_missing_usage) missing_usage FROM sessions').get(),
    unknown_fields: db.prepare('SELECT * FROM unknown_fields ORDER BY count DESC LIMIT 100').all(),
  };
}
