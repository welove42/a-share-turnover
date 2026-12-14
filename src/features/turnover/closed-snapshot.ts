import { isSnapshot, normalizeDate, session, timeToMinute } from './market';

/**
 * Return the latest completed A-share trading date only when the current
 * session is closed. A new trading day is reset locally at 09:00.
 */
function latestClosedTradingDate(now: Date, closedDates: string[] = []): string | null {
  if (!Number.isFinite(now.getTime())) return null;
  const current = session(now, closedDates);
  const sameDay = current.phase === 'settling' || current.phase === 'after';
  if (!sameDay && current.phase !== 'closed' && !(current.phase === 'before' && current.minute < 540)) return null;

  return sameDay ? current.date : previousTradingDate(current.date, closedDates);
}

function previousTradingDate(date: string, closedDates: string[]): string | null {
  const midday = Date.parse(`${date}T12:00:00+08:00`);
  // Bound the search for unusual user-specified calendars or invalid clocks.
  for (let days = 1; days < 3700; days++) {
    const candidate = new Date(midday - days * 86400000);
    const clock = session(candidate, closedDates);
    if (clock.phase !== 'closed') return clock.date;
  }
  return null;
}

/**
 * Do not infer a final close solely from a late request: both source quotes
 * must actually be stamped at or after 15:00 on the latest trading date,
 * and the paired minute series must contain a comparable 15:00 endpoint.
 */
function isConfirmedCloseSnapshot(snapshot: unknown, now: Date, closedDates: string[] = []): boolean {
  if (!isSnapshot(snapshot) || !Number.isFinite(now.getTime())) return false;
  const date = latestClosedTradingDate(now, closedDates);
  if (!date || snapshot.date !== date) return false;
  if (snapshot.comparisonTime !== '15:00' || !snapshot.sameTime || snapshot.sameTime.current <= 0) return false;
  // Minute endpoints and index quotes can differ slightly in rounding, but a
  // stale cumulative quote must not pass merely because its clock advanced.
  const total = snapshot.markets.reduce((sum, market) => sum + market.amount, 0);
  const tolerance = Math.max(20000, snapshot.amount * 0.0001);
  if (
    snapshot.amount <= 0 ||
    snapshot.markets.some((market) => market.amount <= 0) ||
    Math.abs(total - snapshot.amount) > 1 ||
    Math.abs(snapshot.sameTime.current - snapshot.amount) > tolerance
  )
    return false;
  const sampled = Date.parse(snapshot.fetchedAt);
  const close = Date.parse(`${date}T15:00:00+08:00`);
  if (!Number.isFinite(sampled) || sampled < close || sampled > now.getTime()) return false;

  return snapshot.markets.every((market) => {
    try {
      const timestamp = market.timestamp;
      if (normalizeDate(timestamp.slice(0, 8)) !== date || timeToMinute(timestamp.slice(8, 12)) < 900) return false;
      if (Number(timestamp.slice(12, 14)) > 59) return false;
      const quoted = Date.parse(
        `${date}T${timestamp.slice(8, 10)}:${timestamp.slice(10, 12)}:${timestamp.slice(12, 14)}+08:00`
      );
      return Number.isFinite(quoted) && quoted <= sampled && quoted <= now.getTime();
    } catch {
      return false;
    }
  });
}

export { latestClosedTradingDate, previousTradingDate, isConfirmedCloseSnapshot };
