// One localhost port serves: OTLP/HTTP JSON (/v1/metrics, /v1/logs), JSON API (/api/*), dashboard (/).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { DB } from './db.ts';
import { ingestOtlp } from './otlp.ts';
import { listSessions, sessionSummary, attribution, compareConfigs, parserHealth } from './analysis.ts';

export const DEFAULT_PORT = Number(process.env.HARNESS_METER_PORT ?? 4318); // 4318 = standard OTLP/HTTP port
const INDEX = path.join(import.meta.dirname, '..', 'public', 'index.html');
const MAX_BODY = 50 * 1024 * 1024;

let running: { url: string } | null = null;

export function startHttp(db: DB, port = DEFAULT_PORT): Promise<{ url: string; started: boolean }> {
  if (running) return Promise.resolve({ ...running, started: false });
  const url = `http://127.0.0.1:${port}`;
  const server = http.createServer((req, res) => handle(db, req, res).catch(e => send(res, 500, { error: String(e?.message ?? e) })));
  return new Promise((resolve, reject) => {
    server.once('error', (e: any) => e.code === 'EADDRINUSE' ? resolve({ url, started: false }) : reject(e)); // another instance owns it; same DB file
    server.listen(port, '127.0.0.1', () => { running = { url }; resolve({ url, started: true }); });
  });
}

function send(res: http.ServerResponse, code: number, body: unknown, type = 'application/json') {
  res.writeHead(code, { 'content-type': type });
  res.end(type === 'application/json' ? JSON.stringify(body) : body as string);
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const c of req) { size += c.length; if (size > MAX_BODY) throw new Error('body too large'); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}

async function handle(db: DB, req: http.IncomingMessage, res: http.ServerResponse) {
  const u = new URL(req.url ?? '/', 'http://x');
  if (req.method === 'POST' && (u.pathname === '/v1/metrics' || u.pathname === '/v1/logs')) {
    if (!String(req.headers['content-type']).includes('json')) return send(res, 415, { error: 'set OTEL_EXPORTER_OTLP_PROTOCOL=http/json' });
    ingestOtlp(db, u.pathname, JSON.parse(await readBody(req)));
    return send(res, 200, {});
  }
  if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });
  const m = /^\/api\/session\/([^/]+)(\/attribution)?$/.exec(u.pathname);
  if (m) {
    const out = m[2] ? attribution(db, m[1]) : sessionSummary(db, m[1]);
    return out ? send(res, 200, out) : send(res, 404, { error: 'unknown session' });
  }
  switch (u.pathname) {
    case '/api/sessions': return send(res, 200, listSessions(db));
    case '/api/compare': return send(res, 200, compareConfigs(db, u.searchParams.get('task_id') ?? undefined));
    case '/api/health': return send(res, 200, parserHealth(db));
    case '/': return send(res, 200, fs.readFileSync(INDEX, 'utf8'), 'text/html; charset=utf-8');
  }
  send(res, 404, { error: 'not found' });
}
