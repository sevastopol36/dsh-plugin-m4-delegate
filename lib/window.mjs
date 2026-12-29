/**
 * Local-clock routing facts for the M4 delegate.
 *
 * The discounted MiniMax Code window (23:00 -> 09:00 by default) crosses
 * midnight, so containment and the next boundary both have to be computed
 * against a wrapping interval rather than a plain start < end comparison.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Parse "HH:MM" (or "H:MM") into minute-of-day, or undefined when malformed. */
export function parseClock(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim());
  if (match === null) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return undefined;
  return { hour, minute, minutes: hour * 60 + minute };
}

/** The occurrence of a minute-of-day on `base`'s local date. */
function clockOn(base, minutes) {
  const day = new Date(base.getTime());
  day.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
  return day;
}

/** The next occurrence of a minute-of-day strictly after `now`. */
function nextClock(now, minutes) {
  const today = clockOn(now, minutes);
  if (today.getTime() > now.getTime()) return today;
  const tomorrow = new Date(now.getTime() + DAY_MS);
  return clockOn(tomorrow, minutes);
}

/** Human-readable offset such as "13h 28m". */
export function describeOffset(ms) {
  const totalMinutes = Math.max(0, Math.round(ms / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  if (minutes === 0) return `${hours}h`;
  return `${hours}h ${minutes}m`;
}

/** Local "YYYY-MM-DD HH:MM:SS" without depending on locale formatting. */
export function formatLocal(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/**
 * Resolve the current routing state.
 *
 * @param {Date} now - instant to classify.
 * @param {string} windowStart - discounted-window start, local "HH:MM".
 * @param {string} windowEnd - discounted-window end, local "HH:MM".
 * @returns {{inside: boolean, wraps: boolean, start: string, end: string,
 *   windowLabel: string, nowLabel: string, nextChange: Date, nextLabel: string,
 *   minutesUntilChange: number, phase: string}|null} facts, or null for a malformed window.
 */
export function scheduleFacts(now, windowStart, windowEnd) {
  const start = parseClock(windowStart);
  const end = parseClock(windowEnd);
  if (start === undefined || end === undefined || start.minutes === end.minutes) return null;

  const wraps = start.minutes > end.minutes;
  const minutes = now.getHours() * 60 + now.getMinutes();
  const inside = wraps
    ? minutes >= start.minutes || minutes < end.minutes
    : minutes >= start.minutes && minutes < end.minutes;

  const nextChange = inside ? nextClock(now, end.minutes) : nextClock(now, start.minutes);
  const pad = (value) => String(value).padStart(2, '0');

  return {
    inside,
    wraps,
    start: windowStart,
    end: windowEnd,
    windowLabel: `${windowStart}-${windowEnd}${wraps ? ' (crosses midnight)' : ''}`,
    nowLabel: formatLocal(now),
    nextChange,
    nextLabel: `${inside ? 'discount ends' : 'discount starts'} at ${pad(nextChange.getHours())}:${pad(nextChange.getMinutes())}`,
    minutesUntilChange: Math.max(0, Math.round((nextChange.getTime() - now.getTime()) / 60000)),
    phase: inside ? 'discount-window' : 'standard-hours',
  };
}
