'use strict';
/*
 * Recognises Claude Code's usage/rate-limit message in a run's output and works
 * out when it resets, so the run is recorded `interrupted` with `retry_after`
 * and resumed by itself after that time (runs.autoResume, while the MCP server is up).
 *
 *   "You've hit your 5-hour limit · resets 9:50pm (Asia/Kuala_Lumpur)"
 *   "You've hit your weekly limit · resets Dec 14, 9am (Asia/Kuala_Lumpur)"
 *   "Claude AI usage limit reached|1765461000"          (older form: epoch seconds)
 */

const LIMIT_RE = /(you['’]ve hit your [^\n·∙•]*limit|usage limit reached|rate limit reached|[0-9]+-hour limit reached|weekly limit reached)/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const GRACE_MS = 2 * 60000;
const FALLBACK_MS = 60 * 60000;

/* Milliseconds a zone is ahead of UTC at `ms`. */
function tzOffset(tz, ms) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(new Date(ms)).reduce((o, p) => (o[p.type] = p.value, o), {});
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function validTz(tz) {
  if (!tz) return null;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return null; }
}

/* The instant a wall-clock time in a zone happens: the next one after `now` unless a date is given. */
function resetTime({ month, day, hour, minute, tz }, now) {
  const zone = validTz(tz) || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const local = new Date(now + tzOffset(zone, now));   // wall clock in the zone, as UTC fields
  let y = local.getUTCFullYear(), m = local.getUTCMonth(), d = local.getUTCDate();
  if (month !== undefined) { m = month; d = day; }
  const at = (yy, mm, dd) => { const guess = Date.UTC(yy, mm, dd, hour, minute); const t = guess - tzOffset(zone, guess); return t - (tzOffset(zone, t) - tzOffset(zone, guess)); };
  let t = at(y, m, d);
  if (month === undefined) { if (t <= now) t = at(y, m, d + 1); }
  else if (t < now - 86400000) t = at(y + 1, m, d);
  return t;
}

/*
 * detect(text, now) -> null, or { message, retry_after (ISO), guessed }.
 * Looks at the last limit message in the text.
 */
function detect(text, now = Date.now()) {
  const t = String(text || '');
  const lines = t.split(/\r?\n/).filter(l => LIMIT_RE.test(l));
  if (!lines.length) return null;
  const line = lines[lines.length - 1];
  // The message may sit inside a JSON event line: take just the sentence.
  const msgMatch = /(you['’]ve hit your[^"\n]*|claude ai usage limit reached[^"\n]*|[^"\n]*limit reached[^"\n]*)/i.exec(line);
  const message = (msgMatch ? msgMatch[1] : line).trim().slice(0, 300);
  let at = null;
  const epoch = /limit reached\|(\d{9,13})/i.exec(message);
  if (epoch) {
    const n = +epoch[1];
    at = n < 1e12 ? n * 1000 : n;
  } else {
    const r = /resets\s+(?:on\s+)?(?:([a-z]{3,9})\.?\s+(\d{1,2}),?\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]+)\))?/i.exec(message);
    if (r) {
      let hour = +r[3];
      const minute = r[4] ? +r[4] : 0;
      const ap = (r[5] || '').toLowerCase();
      if (ap === 'pm' && hour < 12) hour += 12;
      if (ap === 'am' && hour === 12) hour = 0;
      const mi = r[1] ? MONTHS.indexOf(r[1].slice(0, 3).toLowerCase()) : -1;
      if (hour < 24 && minute < 60) {
        at = resetTime({ month: mi >= 0 ? mi : undefined, day: mi >= 0 ? +r[2] : undefined, hour, minute, tz: r[6] }, now);
      }
    }
  }
  const guessed = !at || !(at > now - 86400000);
  const when = guessed ? now + FALLBACK_MS : Math.max(at, now) + GRACE_MS;
  return { message, retry_after: new Date(when).toISOString(), guessed };
}

module.exports = { detect, resetTime, tzOffset, LIMIT_RE };
