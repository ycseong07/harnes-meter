// Transcript (~/.claude/projects/<proj>/<session>.jsonl + <session>/subagents/agent-*.jsonl) -> events/api_calls/turns.
// Every field name used here was observed in real files; see docs/SCHEMA.md.
import fs from 'node:fs';
import path from 'node:path';
import { type DB, normModel, sha256 } from './db.ts';

// Top-level keys observed per record type (Claude Code 2.1.308-2.1.319). Anything else -> unknown_fields.
const K = (s: string) => new Set(s.split(','));
const COMMON = 'parentUuid,isSidechain,type,uuid,timestamp,userType,entrypoint,cwd,sessionId,version,gitBranch,session_id,slug,agentId';
export const KNOWN_FIELDS: Record<string, Set<string>> = {
  user: K(COMMON + ',promptId,message,permissionMode,origin,promptSource,turnOrigin,turnPosition,toolUseResult,serverClassifierContext,sandboxed,sourceToolAssistantUUID,permissionDecision,isMeta,turnCompanion,sourceToolUseID,queueSkipSlashCommands,queueSkipAttachments,isVisibleInTranscriptOnly,isCompactSummary,mcpMeta,toolDenialKind,toolEndsTurn'),
  assistant: K(COMMON + ',message,thinkingDurationMs,thinkingDisplay,serverClassifierRequest,apiBlockIndex,requestId,requestRef,requestedModel,promptCacheRequested,advisorModel,effort,perTurnEffort,wireToolInputs,attributionSkill,attributionPlugin,wireIngestContext,attributionMcpServer,attributionMcpTool,toolInputStreamMs,attributionAgent,isApiErrorMessage,error'),
  attachment: K(COMMON + ',attachment,rendered,renderedRole,renderedBesideToolResult,renderedInHumanTurn'),
  system: K(COMMON + ',subtype,hookCount,hookInfos,hookErrors,hookAdditionalContext,preventedContinuation,stopReason,hasOutput,level,toolUseID,durationMs,messageCount,isMeta,content,commandRun,pendingBackgroundAgentCount,logicalParentUuid,compactMetadata'),
  'api-request': K('type,sessionId,id,timestamp,version,querySource,shapeHash,params,keep,tail,cacheControl,requestDigest,base,agentId'),
  'api-request-shape': K('type,sessionId,shapeHash,timestamp,version,shape,agentId'),
  'api-request-blob': K('type,sessionId,hash,message,agentId'),
  'cost-state': K('type,sessionId,totalCostUSD,totalAPIDuration,totalAPIDurationWithoutRetries,totalToolDuration,totalLinesAdded,totalLinesRemoved,totalDuration,startTime,modelUsage,hasUnknownModelCost'),
};
// Types seen but not used for measurement (kept raw only).
const PASSTHROUGH = K('last-prompt,mode,permission-mode,session-owner,atis-latch,ai-title,tools-used,custom-title,agent-name,queue-operation,frame-link,artifact-comment-monitor,artifact-autoreact-ledger,bridge-session,summary,file-history-snapshot');

// Rendered attachments that are user/conversation content, not harness overhead.
const CONVERSATION_ATTACHMENTS = K('file,edited_text_file,opened_file_in_ide,selected_lines_in_ide,queued_command,compact_file_reference,read_truncation_notice,peer_mention,skill_mention');
const ATTACHMENT_KIND: Record<string, string> = {
  skill_listing: 'skill_listing', deferred_tools_delta: 'deferred_tool_listing', mcp_instructions_delta: 'mcp_instructions',
  agent_listing_delta: 'agent_listing', instructions: 'claude_md', hook_additional_context: 'hook_context',
  hook_success: 'hook_context', invoked_skills: 'skill_body',
};

type Elem = { scope: string; id: string; kind: string; name: string; content: string; ts: string };

const asText = (c: unknown): string => typeof c === 'string' ? c : JSON.stringify(c ?? '');
const isToolResult = (m: any) => Array.isArray(m?.content) && m.content.some((b: any) => b?.type === 'tool_result');
const preview = (c: unknown) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b: any) => b.type === 'text').map((b: any) => b.text).join(' ') : '').slice(0, 200);

export type IngestResult = { sessionId: string; files: number; lines: number; badJson: number; apiCalls: number };

export function ingestTranscript(db: DB, mainPath: string): IngestResult {
  const sessionDir = mainPath.replace(/\.jsonl$/, '');
  const subDir = path.join(sessionDir, 'subagents');
  const subFiles = fs.existsSync(subDir) ? fs.readdirSync(subDir).filter(f => f.endsWith('.jsonl')).map(f => path.join(subDir, f)) : [];

  const q = {
    raw: db.prepare('INSERT OR IGNORE INTO transcript_records VALUES (?,?,?,?,?,?,?)'),
    unk: db.prepare('INSERT INTO unknown_fields VALUES (?,?,1,?) ON CONFLICT DO UPDATE SET count=count+1'),
    call: db.prepare(`INSERT OR IGNORE INTO api_calls VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
    turn: db.prepare('INSERT OR IGNORE INTO turns(session_id,prompt_id,idx,started_at,is_meta,prompt_preview) VALUES (?,?,?,?,?,?)'),
    compact: db.prepare('UPDATE turns SET compaction=1, compaction_trigger=?, compaction_pre_tokens=? WHERE session_id=? AND prompt_id=?'),
    shape: db.prepare('INSERT OR IGNORE INTO shapes VALUES (?,?)'),
    elem: db.prepare('INSERT OR REPLACE INTO harness_elements VALUES (?,?,?,?,?,?,?,?,?)'),
    blob: db.prepare('INSERT OR IGNORE INTO blobs VALUES (?,?)'),
  };

  let sessionId = path.basename(mainPath, '.jsonl');
  let cwd: string | null = null, version: string | null = null, firstTs: string | null = null, lastTs: string | null = null;
  let lines = 0, badJson = 0, unknownType = 0, missingUsage = 0, apiCalls = 0;
  const promptByToolUse = new Map<string, string>();   // main-thread tool_use id -> turn
  const promptByAgent = new Map<string, string>();     // agentId -> turn (from Agent tool result)
  const skillByToolUse = new Map<string, string>();
  const elems: Elem[] = [];
  const compactions: { scope: string; ts: string }[] = [];

  db.exec('BEGIN');
  try {
    for (const file of [mainPath, ...subFiles]) {
      const isMain = file === mainPath;
      const meta = isMain ? null : readJson(file.replace(/\.jsonl$/, '.meta.json'));
      const fileAgentId = isMain ? null : path.basename(file, '.jsonl').replace(/^agent-/, '');
      const scope = fileAgentId ?? 'main';
      const parentPrompt = () => (meta?.toolUseId && promptByToolUse.get(meta.toolUseId)) || (fileAgentId && promptByAgent.get(fileAgentId)) || null;
      const reqInfo = new Map<string, { querySource?: string; shapeHash?: string }>();
      let curPrompt: string | null = null, pendingCompact: any = null, turnIdx = 0;

      const text = fs.readFileSync(file, 'utf8').split('\n');
      for (let i = 0; i < text.length; i++) {
        const l = text[i];
        if (!l.trim()) continue;
        lines++;
        let r: any;
        try { r = JSON.parse(l); } catch {
          badJson++; q.raw.run(file, i + 1, sessionId, fileAgentId, null, 0, l); continue;
        }
        const fresh = q.raw.run(file, i + 1, r.sessionId ?? sessionId, fileAgentId, r.type ?? null, 1, l).changes === 1;
        // unknown types/fields are counted once per stored line (re-ingest is idempotent)
        if (fresh) {
          const known = KNOWN_FIELDS[r.type];
          if (!known && !PASSTHROUGH.has(r.type)) { unknownType++; q.unk.run(String(r.type), '<record type>', sessionId); }
          else if (known) for (const k of Object.keys(r)) if (!known.has(k)) q.unk.run(r.type, k, sessionId);
        } else if (!KNOWN_FIELDS[r.type] && !PASSTHROUGH.has(r.type)) unknownType++;

        if (isMain && r.sessionId) sessionId = r.sessionId;
        if (r.timestamp) { firstTs ??= r.timestamp; lastTs = r.timestamp; }
        if (isMain) { cwd ??= r.cwd ?? null; version = r.version ?? version; }

        switch (r.type) {
          case 'api-request': reqInfo.set(r.id, { querySource: r.querySource, shapeHash: r.shapeHash }); break;
          case 'api-request-shape': q.shape.run(r.shapeHash, JSON.stringify(r.shape)); break;
          case 'user': {
            if (isMain && r.promptId && !isToolResult(r.message) && r.promptId !== curPrompt) {
              curPrompt = r.promptId;
              q.turn.run(sessionId, r.promptId, turnIdx++, r.timestamp, r.isMeta ? 1 : 0, preview(r.message?.content));
              if (pendingCompact) { q.compact.run(pendingCompact.trigger, pendingCompact.preTokens, sessionId, curPrompt); pendingCompact = null; }
            }
            if (isMain && r.toolUseResult?.agentId && curPrompt) promptByAgent.set(r.toolUseResult.agentId, curPrompt);
            // Skill body: meta user message produced by the Skill tool
            if (r.isMeta && r.sourceToolUseID && skillByToolUse.has(r.sourceToolUseID))
              elems.push({ scope, id: 'skill_body:' + skillByToolUse.get(r.sourceToolUseID), kind: 'skill_body', name: skillByToolUse.get(r.sourceToolUseID)!, content: asText(r.message?.content), ts: r.timestamp });
            break;
          }
          case 'attachment': {
            const a = r.attachment ?? {};
            if (!Array.isArray(r.rendered) || !r.rendered.length || CONVERSATION_ATTACHMENTS.has(a.type)) break;
            const kind = ATTACHMENT_KIND[a.type] ?? 'harness_misc';
            const name = a.type === 'instructions' ? (a.files ?? []).map((f: any) => f.path).join(',') : a.type;
            const content = r.rendered.map((x: any) => asText(x?.content)).join('\n');
            elems.push({ scope, id: `${kind}:${name}`, kind, name, content, ts: r.timestamp });
            break;
          }
          case 'system':
            if (r.subtype === 'compact_boundary') {
              compactions.push({ scope, ts: r.timestamp });
              const m = r.compactMetadata ?? {};
              if (isMain) { if (curPrompt) q.compact.run(m.trigger ?? null, m.preTokens ?? null, sessionId, curPrompt); else pendingCompact = m; }
            }
            break;
          case 'assistant': {
            const m = r.message ?? {};
            for (const b of m.content ?? []) if (b?.type === 'tool_use') {
              if (isMain && curPrompt) promptByToolUse.set(b.id, curPrompt);
              if (b.name === 'Skill') skillByToolUse.set(b.id, b.input?.skill ?? '?');
            }
            if (!r.requestId || m.model === '<synthetic>') break;
            const u = m.usage;
            if (!u) { missingUsage++; break; }
            const ri = reqInfo.get(r.requestRef) ?? {};
            const attribution = ['attributionSkill', 'attributionPlugin', 'attributionMcpServer', 'attributionMcpTool', 'attributionAgent']
              .filter(k => r[k]).reduce((o: any, k) => (o[k] = r[k], o), {});
            // All blocks of one API call carry identical usage (verified on 1892 requests), so first one wins.
            apiCalls += q.call.run(r.requestId, sessionId, fileAgentId, isMain ? curPrompt : parentPrompt(), r.timestamp, normModel(m.model),
              ri.querySource ?? (isMain ? null : 'subagent'), ri.shapeHash ?? null,
              u.input_tokens ?? 0, u.output_tokens ?? 0, u.cache_creation_input_tokens ?? 0,
              u.cache_creation?.ephemeral_5m_input_tokens ?? null, u.cache_creation?.ephemeral_1h_input_tokens ?? null,
              u.cache_read_input_tokens ?? 0, u.output_tokens_details?.thinking_tokens ?? null,
              Object.keys(attribution).length ? JSON.stringify(attribution) : null, JSON.stringify(u)).changes;
            break;
          }
        }
      }
    }
    // Element lifetime: from injection until the next compact_boundary in the same scope.
    for (const e of elems) {
      const until = compactions.filter(c => c.scope === e.scope && c.ts > e.ts).map(c => c.ts).sort()[0] ?? null;
      const h = sha256(e.content);
      q.blob.run(h, e.content);
      q.elem.run(sessionId, e.scope, e.id, e.kind, e.name, e.content.length, e.ts, until, h);
    }
    db.prepare(`INSERT OR REPLACE INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(sessionId, mainPath, cwd, version, firstTs, lastTs, lines, badJson, unknownType, missingUsage, new Date().toISOString());
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { sessionId, files: 1 + subFiles.length, lines, badJson, apiCalls };
}

function readJson(f: string): any { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }

/** Backfill: every <session>.jsonl directly under ~/.claude/projects/<proj>/ */
export function findTranscripts(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).flatMap(p => {
    const d = path.join(root, p);
    return fs.statSync(d).isDirectory() ? fs.readdirSync(d).filter(f => f.endsWith('.jsonl')).map(f => path.join(d, f)) : [];
  });
}
