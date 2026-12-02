// dsh-im-notify — inspect how a persisted DSH session stores ask_user_question.
// Usage: node scripts/probe-session-ask.mjs <session.v4.jsonl.zstd | session.json> [needle]
// Decompresses (zstd JSONL) / parses the session store, counts event types,
// and dumps the `data` of tool/call events whose tool name matches the needle
// (default ask_user_question) so we can see the REAL `arguments` shape the
// Host emits — including when it is streamed / partial / string-encoded.
import { readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';

const file = process.argv[2];
const needle = process.argv[3] ?? 'ask_user_question';
if (!file) {
  console.error('usage: node scripts/probe-session-ask.mjs <session-store> [needle]');
  process.exit(2);
}
const raw = readFileSync(file);
const text = file.endsWith('.zstd') ? zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8');
console.log(`file=${file} bytes=${raw.length} decoded=${text.length}`);

let records;
if (file.endsWith('.jsonl') || file.endsWith('.zstd')) {
  records = text.split('\n').filter((line) => line.trim()).map((line, index) => {
    try { return JSON.parse(line); } catch (error) { return { __parseError: error.message, __line: index }; }
  });
} else {
  const parsed = JSON.parse(text);
  records = Array.isArray(parsed) ? parsed : [parsed];
}
const bad = records.filter((r) => r?.__parseError);
console.log(`records=${records.length} parseErrors=${bad.length}`);
if (bad.length) console.log(`  first bad line: ${bad[0].__line} ${bad[0].__parseError}`);
console.log(`record wrapper keys (first 3): ${records.slice(0, 3).map((r) => (r && typeof r === 'object' && !r.__parseError ? Object.keys(r).join('|') : typeof r)).join('  //  ')}`);

const types = new Map();
const hits = [];
for (let i = 0; i < records.length; i++) {
  const record = records[i];
  const event = record?.event ?? record;
  if (!event || typeof event !== 'object') continue;
  if (typeof event.type === 'string') types.set(event.type, (types.get(event.type) ?? 0) + 1);
  const d = event.data;
  if (event.type === 'tool/call' && d && typeof d === 'object' && d.name === needle) {
    hits.push({ index: i, record, event });
  }
}
console.log('\nevent types seen:');
for (const [type, count] of [...types.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  console.log(`  ${type}  ×${count}`);
}
console.log(`\ntool/call hits for ${needle}: ${hits.length}`);
for (const hit of hits.slice(-2)) {
  const { index, record, event } = hit;
  const d = event.data;
  console.log(`\n--- record[${index}] seq=${event.seq} time=${event.time}`);
  console.log(`record keys: ${Object.keys(record).join(',')}`);
  console.log(`event keys: ${Object.keys(event).join(',')}`);
  console.log(`data keys: ${Object.keys(d).join(',')}`);
  console.log(`arguments: typeof=${typeof d.arguments} isArray=${Array.isArray(d.arguments)}`);
  const dump = JSON.stringify(d.arguments ?? d.input ?? d.args ?? d, null, 2);
  console.log(dump.length > 4000 ? `${dump.slice(0, 4000)}\n…(truncated ${dump.length} chars)` : dump);
}
