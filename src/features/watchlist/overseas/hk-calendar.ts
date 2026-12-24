import { HK, HK_HALF } from '../../reminders/calendar-data';

// 香港证券现货市场日历，2026/2027 年港交所 CT/075/25、CT/077/26；
// 年末半日市另见 CT/191/26。不能用港股通或结算日历代替。
// https://www.hkex.com.hk/Services/Trading-hours-and-Severe-Weather-Arrangements/Trading-Hours/Securities-Market
const halves = new Set(HK_HALF.map(([, date]) => date));

export function hkClock(now: Date) {
  // 香港 UTC+8，无夏令时。
  const local = new Date(now.getTime() + 8 * 3600000);
  const date = local.toISOString().slice(0, 10);
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  const year = local.getUTCFullYear();
  const calendarCovered = year === 2026 || year === 2027;
  const closedDay =
    local.getUTCDay() === 0 ||
    local.getUTCDay() === 6 ||
    HK.some(([, start, end]) => date >= start && date <= (end || start));
  const earlyClose = !closedDay && halves.has(date);
  const continuousEnd = earlyClose ? 720 : 960;
  // 适用收市竞价的证券最迟在 12:10 / 16:10 随机收市。
  const closeMinute = continuousEnd + 10;
  const polling =
    !closedDay &&
    ((minute >= 570 && minute < 720) || (!earlyClose && minute >= 780 && minute < continuousEnd));
  const quotePolling = polling || (!closedDay && minute >= continuousEnd && minute < closeMinute);
  return {
    date,
    tradingDate: date,
    minute,
    calendarCovered,
    closedDay,
    earlyClose,
    continuousEnd,
    closeMinute,
    polling, // 仅持续交易，现有异动提醒不在收市竞价或收盘确认期间发出。
    quotePolling,
    phase: quotePolling ? ('regular' as const) : ('closed' as const)
  };
}

/** 最迟竞价结束后两分钟内至多发一次自动确认；不把请求时间当作收盘价证明。 */
export function hkClosingConfirmation(clock: ReturnType<typeof hkClock>, lastAttempt: number): boolean {
  if (clock.closedDay || clock.minute < clock.closeMinute || clock.minute >= clock.closeMinute + 2) return false;
  const close = Date.parse(clock.date + 'T00:00:00+08:00') + clock.closeMinute * 60000;
  return lastAttempt < close;
}
