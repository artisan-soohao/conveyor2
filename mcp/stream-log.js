'use strict';
/*
 * Turns the background run's `claude -p --output-format stream-json` output into
 * a readable progress log, one line per action:
 *
 *   [11:42:03] Bash: php artisan test --filter=Foo
 *   [11:42:09] Read: core/app/Http/Controllers/OrderController.php
 *   [11:42:15] says: The plan is ready for approval.
 *
 * The launcher keeps the raw events in claude.jsonl and writes these lines to
 * claude.log, which is what conveyor_status tails.
 */

const MAX = 200;
const oneLine = (s, max = MAX) => {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const stamp = d => (d || new Date()).toTimeString().slice(0, 8);

/* The most telling argument of a tool call, for the one-line summary. */
function toolTarget(name, input) {
  const i = input || {};
  if (name === 'Bash' || name === 'PowerShell') return i.description ? `${i.command} (${i.description})` : i.command;
  if (name === 'Skill') return i.skill;
  if (name === 'Agent' || name === 'Task') return [i.subagent_type, i.description].filter(Boolean).join(': ');
  for (const k of ['file_path', 'path', 'pattern', 'url', 'query', 'skill', 'description', 'prompt']) if (i[k]) return i[k];
  const s = JSON.stringify(i);
  return s === '{}' ? '' : s;
}

/* Log lines for one stream-json event (possibly none). */
function formatEvent(ev, now) {
  const at = `[${stamp(now)}]`;
  if (!ev || typeof ev !== 'object') return [];
  if (ev.type === 'system' && ev.subtype === 'init') {
    return [`${at} session started (model ${ev.model || '?'})`];
  }
  const content = ev.message && Array.isArray(ev.message.content) ? ev.message.content : [];
  if (ev.type === 'assistant') {
    const out = [];
    for (const c of content) {
      if (c.type === 'tool_use') out.push(oneLine(`${at} ${c.name}: ${toolTarget(c.name, c.input)}`));
      else if (c.type === 'text' && c.text && c.text.trim()) out.push(oneLine(`${at} says: ${c.text}`));
    }
    return out;
  }
  if (ev.type === 'user') {
    // Only failures are worth a line; successful results would drown the log.
    return content.filter(c => c.type === 'tool_result' && c.is_error).map(c => {
      const text = typeof c.content === 'string' ? c.content : (c.content || []).map(x => x.text || '').join(' ');
      return oneLine(`${at}   ! tool error: ${text}`);
    });
  }
  if (ev.type === 'result') {
    const secs = ev.duration_ms ? ` in ${Math.round(ev.duration_ms / 1000)}s` : '';
    const cost = typeof ev.total_cost_usd === 'number' ? `, $${ev.total_cost_usd.toFixed(2)}` : '';
    const lines = [`${at} session ended: ${ev.subtype || 'done'}${ev.is_error ? ' (error)' : ''}${secs}${cost}`];
    if (ev.result) lines.push(oneLine(`${at} final: ${ev.result}`, 2000));
    return lines;
  }
  return [];
}

/*
 * A line splitter for a stdout stream: feed() chunks, get back finished lines;
 * end() returns whatever is left. Non-JSON lines pass through as-is so nothing
 * Claude prints is lost.
 */
function createFormatter(writeLog, writeRaw) {
  let buf = '';
  const handle = line => {
    if (!line.trim()) return;
    if (writeRaw) writeRaw(`${line}\n`);
    let ev;
    try { ev = JSON.parse(line); } catch { writeLog(`${line}\n`); return; }
    for (const l of formatEvent(ev)) writeLog(`${l}\n`);
  };
  return {
    feed(chunk) {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
    },
    end() { if (buf) handle(buf); buf = ''; },
  };
}

module.exports = { formatEvent, createFormatter, toolTarget };
