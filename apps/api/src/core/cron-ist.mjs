const IST_OFFSET_MS = 330 * 60 * 1000;
const CRON_FIELDS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const CRON_LOOKBACK_DAYS = 366;

export const MIN_SCHEDULE_GAP_MINUTES = 15;

function cronField(text, [min, max]) {
  const values = new Set();
  for (const part of text.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    let lo = min, hi = max;
    if (m[1] !== '*') { lo = Number(m[2]); hi = m[3] === undefined ? (m[4] ? max : lo) : Number(m[3]); }
    const step = m[4] === undefined ? 1 : Number(m[4]);
    if (lo < min || hi > max || lo > hi || step < 1) return null;
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
}

/** Parses a 5-field IST cron expression; returns null when it is not supported. */
export function parseCron(expr) {
  if (typeof expr !== 'string' || expr.length > 120) return null;
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const fields = parts.map((part, i) => cronField(part, CRON_FIELDS[i]));
  if (fields.some(f => !f || !f.size)) return null;
  const [minutes, hours, dom, months, dowRaw] = fields;
  const dow = new Set([...dowRaw].map(d => d % 7));
  return { minutes, hours, dom, months, dow, domAny: parts[2] === '*', dowAny: parts[4] === '*' };
}

/** Smallest interval between slots on consecutive calendar days. */
export function minCronGapMinutes(cron) {
  if (!cron?.hours?.size || !cron?.minutes?.size) return 0;
  const slots = [];
  for (const hour of cron.hours) {
    for (const minute of cron.minutes) slots.push(hour * 60 + minute);
  }
  slots.sort((a, b) => a - b);
  if (slots.length === 1) return 1440;
  let gap = 1440 - slots.at(-1) + slots[0];
  for (let i = 1; i < slots.length; i += 1) gap = Math.min(gap, slots[i] - slots[i - 1]);
  return gap;
}

function cronDayMatches(cron, date) {
  if (!cron.months.has(date.getUTCMonth() + 1)) return false;
  const domOk = cron.dom.has(date.getUTCDate()), dowOk = cron.dow.has(date.getUTCDay());
  // Standard cron: when both day fields are restricted, either one may match.
  if (cron.domAny || cron.dowAny) return (cron.domAny || domOk) && (cron.dowAny || dowOk);
  return domOk || dowOk;
}

/** Latest IST cron slot at or before `now` (UTC Date), or null if none in the last year. */
export function latestCronSlot(cron, now = new Date()) {
  const local = new Date(Math.floor((now.getTime() + IST_OFFSET_MS) / 60000) * 60000);
  const hours = [...cron.hours].sort((a, b) => b - a), minutes = [...cron.minutes].sort((a, b) => b - a);
  for (let day = 0; day <= CRON_LOOKBACK_DAYS; day++) {
    const date = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - day));
    if (!cronDayMatches(cron, date)) continue;
    for (const h of hours) {
      if (day === 0 && h > local.getUTCHours()) continue;
      for (const m of minutes) {
        if (day === 0 && h === local.getUTCHours() && m > local.getUTCMinutes()) continue;
        return new Date(date.getTime() + (h * 60 + m) * 60000 - IST_OFFSET_MS);
      }
    }
  }
  return null;
}