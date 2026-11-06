// Make a content-stripped excerpt of a real transcript: keeps structure + usage, drops text.
// usage: node scripts/strip-fixture.mjs <in.jsonl> <out.jsonl> [turnsBefore=2] [turnsAfter=2]
import fs from 'node:fs';
const [inp, out, before = 2, after = 2] = process.argv.slice(2);
const recs = fs.readFileSync(inp, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const keep = new Set(['user', 'assistant', 'system']);
const strip = c => typeof c === 'string' ? '[stripped]' : Array.isArray(c) ? c.map(b => ({ ...b, ...(b.text !== undefined && { text: '[stripped]' }), ...(b.thinking !== undefined && { thinking: '' }), ...(b.input && { input: b.name === 'Skill' ? b.input : {} }), ...(b.content !== undefined && { content: '[stripped]' }), ...(b.signature && { signature: '' }) })) : c;
const turnStarts = recs.map((r, i) => r.type === 'user' && r.promptId && !(Array.isArray(r.message?.content) && r.message.content[0]?.type === 'tool_result') ? i : -1).filter(i => i >= 0);
const cb = recs.findIndex(r => r.subtype === 'compact_boundary');
const ti = turnStarts.filter(i => i < cb).length - 1;
const from = turnStarts[Math.max(0, ti - before)], to = turnStarts[ti + after + 1] ?? recs.length;
const kept = recs.slice(from, to).filter(r => keep.has(r.type)).map(r => {
  const o = { ...r, cwd: '/redacted', ...(r.message && { message: { ...r.message, content: strip(r.message.content) } }) };
  delete o.toolUseResult; if (o.content) o.content = '[stripped]'; if (o.compactMetadata) o.compactMetadata = { trigger: r.compactMetadata.trigger, preTokens: r.compactMetadata.preTokens, durationMs: r.compactMetadata.durationMs };
  return JSON.stringify(o);
});
fs.writeFileSync(out, kept.join('\n') + '\n');
console.log(`kept ${kept.length} records, compact_boundary at source line ${cb + 1}`);
