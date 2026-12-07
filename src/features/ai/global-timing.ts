import { US_NIGHT_CALENDAR_START, US_NIGHT_START_MINUTE, usClock } from '../watchlist/overseas/extended-session';
import { shiftUsDate, usMarketDay } from '../watchlist/overseas/us-calendar';
import { japanCashDay } from '../global-indices/japan-calendar';

const MARKETS = {
  us: { name: '美国', zone: 'America/New_York', ids: ['100.NDX', '100.NDX100', '100.SPX', '100.DJIA'] },
  jp: { name: '日本', zone: 'Asia/Tokyo', ids: ['100.N225'] },
  kr: { name: '韩国', zone: 'Asia/Seoul', ids: ['100.KS11', '100.KOSPI200'] }
} as const;
const local = (time: Date, timeZone: string) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      weekday: 'short'
    })
      .formatToParts(time)
      .map((p) => [p.type, p.value])
  );
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    time: `${p.hour}:${p.minute}`,
    minute: Number(p.hour) * 60 + Number(p.minute),
    weekday: !['Sat', 'Sun'].includes(p.weekday)
  };
};
/** 仅标注常规时段，不能据此断言节假日已开市。纽约时区由 Intl 处理夏令时。 */
export function regionalSessions(now: Date) {
  return Object.entries(MARKETS).map(([id, market]) => {
    const clock = local(now, market.zone);
    const usStockClock = id === 'us' ? usClock(now) : undefined;
    const potentialNightDate =
      usStockClock && (usStockClock.minute >= US_NIGHT_START_MINUTE || usStockClock.minute < 240)
        ? usStockClock.minute >= US_NIGHT_START_MINUTE
          ? shiftUsDate(usStockClock.date, 1)
          : usStockClock.date
        : undefined;
    const potentialNightDay = potentialNightDate ? usMarketDay(potentialNightDate) : undefined;
    const unknownUsNight =
      usStockClock?.phase === 'closed' &&
      potentialNightDate !== undefined &&
      potentialNightDate >= US_NIGHT_CALENDAR_START &&
      potentialNightDay &&
      !potentialNightDay.covered &&
      !potentialNightDay.closed;
    // JPX 09:00–11:30 / 12:30–15:30；KRX 09:00–15:30（特殊日期以交易所安排为准）。
    const japanDay = id === 'jp' ? japanCashDay(now) : undefined;
    const phase =
      usStockClock
        ? usStockClock.phase === 'overnight'
          ? 'closed'
          : usStockClock.phase
        : !clock.weekday || japanDay?.closed
          ? 'closed'
          : clock.minute < 540
            ? 'pre'
            : clock.minute >= 930
              ? 'closed'
              : id === 'jp' && clock.minute >= 690 && clock.minute < 750
                ? 'break'
                : 'regular';
    return {
      id,
      name: market.name,
      timeZone: market.zone,
      date: clock.date,
      time: clock.time,
      phase,
      label: { pre: '盘前', regular: '常规交易时段', post: '盘后', break: '午休', closed: '常规时段外' }[phase],
      ...(usStockClock
        ? { calendarCovered: usStockClock.calendarCovered }
        : japanDay
          ? { calendarCovered: japanDay.covered }
          : {}),
      ...(usStockClock?.phase === 'overnight'
        ? {
            stockPhase: 'overnight',
            stockTradingDate: usStockClock.tradingDate,
            stockTiming: '美股个股可能处于夜盘，具体行情及成交以数据源为准；现货指数仍以自身报价时间判断。'
          }
        : unknownUsNight
          ? {
              stockPhase: 'unconfirmed',
              stockTradingDate: potentialNightDate,
              stockTiming: '美国交易日历未覆盖，个股夜盘状态待确认；不能仅据时间推断已开市。'
            }
        : {}),
      basis: japanDay?.closed
        ? `日本现货休市：${japanDay.reason}；以交易所公告为准`
        : japanDay && !japanDay.covered
          ? '日本节假日快照未覆盖本年，仅按常规时段估算；休市以交易所公告为准'
          : usStockClock && !usStockClock.calendarCovered
            ? '美国交易日历未覆盖本年，常规时段仅按工作日估算，不能确认是否开市；以交易所公告为准'
          : '按当地常规时段估算，临时休市以交易所公告为准；以报价时间为准'
    };
  });
}

export function cashTiming(id: string, timestamp: number, now: Date, timestampKind?: string) {
  const market = Object.entries(MARKETS).find(([, v]) => (v.ids as readonly string[]).includes(id));
  if (!market) return {};
  const session = regionalSessions(now).find((s) => s.id === market[0])!;
  const quoteSession = regionalSessions(new Date(timestamp * 1000)).find((s) => s.id === market[0])!;
  const quote = local(new Date(timestamp * 1000), market[1].zone);
  const age = now.getTime() - timestamp * 1000;
  const current =
    session.phase === 'regular' &&
    session.calendarCovered !== false &&
    quoteSession.phase === 'regular' &&
    quoteSession.calendarCovered !== false &&
    quote.date === session.date &&
    age >= 0 &&
    age <= 5 * 60000 &&
    timestampKind !== 'updated';
  return {
    market: session.name,
    quoteLocalTime: `${quote.date} ${quote.time}`,
    quoteTimeZone: session.timeZone,
    currentReference: current,
    usage: current
      ? '当前常规时段报价参考'
      : timestampKind === 'updated'
        ? '来源更新时间，无法确认逐笔报价时效，仅作未确认背景'
        : session.calendarCovered === false || quoteSession.calendarCovered === false
          ? `${session.name}交易日历未覆盖，当前或报价的交易时段未确认，仅作背景`
          : age < 0
            ? '来源时间晚于本机，仅作未确认背景'
            : quoteSession.phase !== 'regular'
              ? '非当前常规时段报价，仅作未确认背景，不代表当前盘前/盘后或个股夜盘走势'
              : session.phase === 'regular'
                ? '较早报价，仅作背景，不代表当前盘中'
                : '较早报价，仅作背景，不代表当前盘前/盘后或个股夜盘走势'
  };
}

export function futureTiming(timestamp: number, now: Date, fetchFailed: boolean) {
  const age = now.getTime() - timestamp * 1000;
  return {
    currentReference: !fetchFailed && age >= 0 && age <= 5 * 60000,
    usage: fetchFailed
      ? '本次获取失败，缓存报价仅作背景'
      : age < 0
        ? '来源时间晚于本机，暂不能确认时效'
        : age > 5 * 60000
          ? '较早期货参考报价，不代表当前走势'
          : '近期盘外情绪参考，不等于现货指数或个股盘前涨跌'
  };
}
