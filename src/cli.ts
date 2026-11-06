#!/usr/bin/env node
// node src/cli.ts <serve|ingest|summary|compare|measure-overhead|reconcile-usage|repro-check> ...
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { openDb } from './db.ts';
import { ingestTranscript, findTranscripts } from './ingest.ts';
import { sessionSummary, attribution, compareConfigs, shapeElements, CHARS_PER_TOKEN, agg, loadPrices } from './analysis.ts';
import { startHttp } from './http.ts';

const [cmd, ...args] = process.argv.slice(2);
const db = openDb();
const out = (x: unknown) => console.log(JSON.stringify(x, null, 1));

switch (cmd) {
  case 'serve': console.log((await startHttp(db, args[0] ? Number(args[0]) : undefined)).url); break;
  case 'ingest': {
    const files = args[0] === '--all' || !args.length ? findTranscripts(path.join(os.homedir(), '.claude', 'projects')) : args;
    let ok = 0;
    for (const f of files) try { ingestTranscript(db, f); ok++; } catch (e) { console.error(f, String(e)); }
    console.log(`ingested ${ok}/${files.length}`);
    break;
  }
  case 'summary': out(sessionSummary(db, args[0])); break;
  case 'compare': out(compareConfigs(db, args[0])); break;
  case 'measure-overhead': await measureOverhead(args[0]); break;
  case 'reconcile-usage': reconcileUsage(args[0], args[1], args[2]); break;
  case 'repro-check': process.exitCode = reproCheck(args[0]) ? 0 : 1; break;
  default: console.error('usage: cli.ts serve [port] | ingest [--all|file...] | summary <sid> | compare [task] | measure-overhead <sid> | reconcile-usage <report.json> <fromISO> <toISO> | repro-check <task>');
}

/** V3: official count_tokens for every harness element of a session; stores token_counts and prints estimate vs measured. */
async function measureOverhead(sid: string) {
  const client = new Anthropic(); // ANTHROPIC_API_KEY (or another SDK-supported credential)
  const model = (db.prepare(`SELECT model FROM api_calls WHERE session_id=? AND agent_id IS NULL ORDER BY ts LIMIT 1`).get(sid) as any)?.model;
  if (!model) throw new Error('no main-thread calls for session');
  const x = [{ role: 'user' as const, content: 'x' }];
  const count = async (p: any) => (await client.messages.countTokens({ model, messages: x, ...p })).input_tokens;
  const base = await count({});
  const shapes = (db.prepare('SELECT DISTINCT shape_hash FROM api_calls WHERE session_id=? AND shape_hash IS NOT NULL').all(sid) as any[]).flatMap(r => shapeElements(db, r.shape_hash));
  const msgs = (db.prepare('SELECT DISTINCT h.kind, h.name, h.content_sha sha, h.chars, b.content FROM harness_elements h JOIN blobs b ON b.sha=h.content_sha WHERE h.session_id=?').all(sid) as any[]);
  const ins = db.prepare('INSERT OR REPLACE INTO token_counts VALUES (?,?,?,?,?)');
  const seen = new Set<string>(); const rows: any[] = [];
  for (const e of [...shapes, ...msgs]) {
    if (seen.has(e.sha)) continue; seen.add(e.sha);
    let tokens: number, method = 'count_tokens';
    try {
      tokens = e.tool ? await count({ tools: e.tool.map(({ cache_control, defer_loading, eager_input_streaming, ...t }: any) => t) }) - base
        : e.kind === 'system_prompt' ? await count({ system: e.content }) - base
        : await count({ messages: [{ role: 'user', content: e.content }] }) - base + 1; // +1: replaces the 'x' token (approx.)
    } catch (err) {
      if (!(err instanceof Anthropic.BadRequestError)) throw err; // auth/rate-limit errors must surface
      tokens = await count({ messages: [{ role: 'user', content: e.content }] }) - base + 1; method = 'count_tokens(as-text)';
    }
    ins.run(e.sha, model, tokens, method, new Date().toISOString());
    rows.push({ kind: e.kind, name: String(e.name).slice(0, 50), chars: e.chars, estimate: Math.ceil(e.chars / CHARS_PER_TOKEN), measured: tokens, method });
  }
  console.table(rows);
  const est = rows.reduce((s, r) => s + r.estimate, 0), mea = rows.reduce((s, r) => s + r.measured, 0);
  console.log(`model ${model}: estimate ${est} vs count_tokens ${mea} tokens (estimate error ${((est - mea) / mea * 100).toFixed(1)}%)`);
  console.log('fixed overhead now:', attribution(db, sid).fixed_overhead);
}

/**
 * V4: compare our token totals with an Admin API usage report saved as JSON
 * (GET /v1/organizations/usage_report/messages?starting_at=..&ending_at=..&group_by[]=model — 확인 필요: field names).
 * Only meaningful for API-key billing where that key is used only by measured sessions.
 */
function reconcileUsage(file: string, from: string, to: string) {
  const rep = JSON.parse(fs.readFileSync(file, 'utf8'));
  const theirs: Record<string, any> = {};
  for (const b of rep.data ?? []) for (const r of b.results ?? []) {
    const t = theirs[r.model] ??= { input: 0, cache_creation: 0, cache_read: 0, output: 0 };
    t.input += r.uncached_input_tokens ?? 0; t.cache_read += r.cache_read_input_tokens ?? 0; t.output += r.output_tokens ?? 0;
    t.cache_creation += (r.cache_creation?.ephemeral_5m_input_tokens ?? 0) + (r.cache_creation?.ephemeral_1h_input_tokens ?? 0);
  }
  const prices = loadPrices(db);
  const rows = Object.entries(theirs).map(([model, t]) => {
    const ours = agg(db.prepare('SELECT * FROM api_calls WHERE model=? AND ts>=? AND ts<?').all(model, from, to) as any[], prices);
    const err = (a: number, b: number) => b ? ((a - b) / b * 100).toFixed(2) + '%' : (a ? 'inf' : '0%');
    return { model, input: err(ours.input, t.input), cache_creation: err(ours.cache_creation, t.cache_creation), cache_read: err(ours.cache_read, t.cache_read), output: err(ours.output, t.output) };
  });
  console.table(rows);
  console.log('target: |error| <= 1% per token type (docs/DESIGN.md V4)');
}

/** V5: same task + same config => fixed overhead constant, and cache reads from run 2 on. */
function reproCheck(task: string): boolean {
  let pass = true;
  for (const g of compareConfigs(db, task).groups) {
    const runs = g.runs;
    const fo = runs.map(r => r.fixed_overhead_tokens_est);
    const fp = runs.map(r => r.first_call_prompt_tokens);
    const spread = (xs: any[]) => (Math.max(...xs) - Math.min(...xs)) / Math.max(...xs);
    const hits = runs.slice(1).map(r => r.first_call_cache_read_tokens);
    const ok1 = spread(fo) <= 0.01, ok2 = spread(fp) <= 0.01, ok3 = runs.length > 1 && hits.every(h => h > 0);
    console.log(`config ${g.config_hash} (${runs.length} runs)`);
    console.log(`  fixed overhead (estimate) ${JSON.stringify(fo)} spread<=1%: ${ok1 ? 'PASS' : 'FAIL'}`);
    console.log(`  first-call prompt tokens  ${JSON.stringify(fp)} spread<=1%: ${ok2 ? 'PASS' : 'FAIL'}`);
    console.log(`  first-call cache_read, run>=2 ${JSON.stringify(hits)} all>0: ${ok3 ? 'PASS' : 'FAIL'}`);
    pass &&= ok1 && ok2 && ok3;
  }
  return pass;
}
