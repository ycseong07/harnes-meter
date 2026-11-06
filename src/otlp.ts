// OTLP/HTTP JSON receiver for Claude Code telemetry. Formats verified with Claude Code 2.1.319 (docs/SCHEMA.md §3).
// shortcut: http/json only (OTEL_EXPORTER_OTLP_PROTOCOL=http/json); add protobuf decoding if a deployment can't switch.
import type { DB } from './db.ts';
import { normModel } from './db.ts';

type Attr = { key: string; value: Record<string, unknown> };
const attrs = (a: Attr[] = []) => Object.fromEntries(a.map(x => [x.key, Object.values(x.value ?? {})[0]]));
const num = (v: unknown) => v === undefined || v === null ? null : Number(v);

export function ingestOtlp(db: DB, urlPath: string, body: any): { points: number; requests: number } {
  let points = 0, requests = 0;
  const now = new Date().toISOString();
  if (urlPath.endsWith('/v1/metrics')) {
    const ins = db.prepare('INSERT INTO otel_metric_points(received_at,session_id,name,token_type,model,query_source,value,start_ns,end_ns,temporality,raw) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    for (const rm of body.resourceMetrics ?? []) for (const sm of rm.scopeMetrics ?? []) for (const m of sm.metrics ?? []) {
      if (!String(m.name).startsWith('claude_code.')) continue;
      const data = m.sum ?? m.gauge;
      for (const dp of data?.dataPoints ?? []) {
        const a = attrs(dp.attributes);
        ins.run(now, a['session.id'] ?? null, m.name, a.type ?? null, normModel(a.model as string), a.query_source ?? null,
          num(dp.asDouble ?? dp.asInt), dp.startTimeUnixNano ?? null, dp.timeUnixNano ?? null, m.sum?.aggregationTemporality ?? null, JSON.stringify(dp));
        points++;
      }
    }
  } else if (urlPath.endsWith('/v1/logs')) {
    const ins = db.prepare('INSERT OR REPLACE INTO otel_api_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const rl of body.resourceLogs ?? []) for (const sl of rl.scopeLogs ?? []) for (const lr of sl.logRecords ?? []) {
      const a = attrs(lr.attributes);
      if (a['event.name'] !== 'api_request' || !a.request_id) continue;
      ins.run(a.request_id, a['session.id'] ?? null, a['prompt.id'] ?? null, normModel(a.model as string), a.query_source ?? null, a['agent.name'] ?? null,
        num(a.input_tokens), num(a.output_tokens), num(a.cache_read_tokens), num(a.cache_creation_tokens),
        num(a.cache_creation_5m_tokens), num(a.cache_creation_1h_tokens), num(a.cost_usd), a['event.timestamp'] ?? null, JSON.stringify(a));
      requests++;
    }
  }
  return { points, requests };
}
