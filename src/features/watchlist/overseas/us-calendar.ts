import { US, US_EARLY } from '../../reminders/calendar-data';

/**
 * 美国交易所假期快照只覆盖 2026–2028 年；临时休市和其他场所时间以公告为准。
 * 使用日期字符串运算，避免运行 VS Code 的机器时区影响交易日归属。
 */
const DAY_MS = 86400000;
const holidays = new Map(US.map(([name, date]) => [date, name]));
const earlyDays = new Set(US_EARLY.map(([, date]) => date));

export function shiftUsDate(date: string, days: number): string {
  return new Date(Date.parse(date + 'T00:00:00Z') + days * DAY_MS).toISOString().slice(0, 10);
}

export function usMarketDay(date: string): {
  date: string;
  covered: boolean;
  closed: boolean;
  earlyClose: boolean;
  reason?: string;
} {
  const year = Number(date.slice(0, 4));
  const covered = year >= 2026 && year <= 2028;
  const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
  const reason = weekday === 0 || weekday === 6 ? '周末' : holidays.get(date);
  return { date, covered, closed: !!reason, earlyClose: covered && earlyDays.has(date), reason };
}

/**
 * 仅当完整覆盖回溯日期时确认上一交易日；边界年份不凭空推测。
 */
export function previousUsTradingDay(date: string): string | undefined {
  for (let days = 1; days <= 10; days++) {
    const candidate = shiftUsDate(date, -days);
    const day = usMarketDay(candidate);
    if (!day.covered) return undefined;
    if (!day.closed) return candidate;
  }
  return undefined;
}
