/** 美股扩展时段：按纽约时区解析行情，涨跌以对应常规收盘价计算。 */
import { requestBuffer } from '../../../core/network/http';
import { normalizeOverseas } from './symbols';
import { normalizeDate, timeToMinute } from '../../turnover/market';
import { previousUsTradingDay, shiftUsDate, usMarketDay } from './us-calendar';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// 部分场外交易场所从美东 20:00 开始夜盘；NYSE Arca 从 21:00 开始。
const US_NIGHT_START_MINUTE = 20 * 60;
const US_NIGHT_CALENDAR_START = '2026-01-01';
const clockFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  weekday: 'short'
});
const number = (value) =>
  typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value))
    ? Number(value)
    : null;
function usClock(now) {
  const p = Object.fromEntries(clockFormat.formatToParts(now).map((p) => [p.type, p.value]));
  const minute = Number(p.hour) * 60 + Number(p.minute),
    weekday = !['Sat', 'Sun'].includes(p.weekday),
    date = `${p.year}-${p.month}-${p.day}`,
    day = usMarketDay(date),
    overnightDate = minute >= US_NIGHT_START_MINUTE ? shiftUsDate(date, 1) : date,
    overnightDay = usMarketDay(overnightDate),
    overnightWindow =
      (minute >= US_NIGHT_START_MINUTE || minute < 240) && overnightDate >= US_NIGHT_CALENDAR_START,
    // 仅表示可能存在场外或交易所夜盘；具体场所和成交仍由数据源确认。
    overnight =
      overnightWindow && overnightDay.covered && !overnightDay.closed,
    regularEnd = day.earlyClose ? 780 : 960,
    postEnd = day.earlyClose ? 1020 : 1200,
    calendarDay = overnightWindow ? overnightDay : day;
  const phase = overnight
    ? 'overnight'
    : day.closed
      ? 'closed'
      : minute >= 240 && minute < 570
        ? 'pre'
        : minute >= 570 && minute < regularEnd
          ? 'regular'
          : minute >= regularEnd && minute < postEnd
            ? 'post'
            : 'closed';
  return {
    date,
    tradingDate: overnight ? overnightDate : date,
    timestamp: p.year + p.month + p.day + p.hour + p.minute + p.second,
    minute,
    weekday,
    phase,
    earlyClose: day.earlyClose,
    calendarCovered: calendarDay.covered,
    calendarReason: calendarDay.covered ? calendarDay.reason : '休市日历未覆盖',
    polling: phase === 'regular',
    // 收盘后留两分钟确认一次收盘行情，避免其他休市时段反复请求。
    quotePolling: phase !== 'closed' || (!day.closed && minute >= postEnd && minute < postEnd + 2)
  };
}
function parseTime(text, year) {
  const m =
    typeof text === 'string' &&
    text.trim().match(/^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)\s+(EST|EDT)$/);
  if (
    !m ||
    !Number.isInteger(year) ||
    year < 2000 ||
    year > 2100 ||
    !MONTHS.includes(m[1]) ||
    +m[3] < 1 ||
    +m[3] > 12 ||
    +m[4] > 59 ||
    +(m[5] || 0) > 59
  )
    return null;
  const pad = (n) => String(n).padStart(2, '0'),
    hour = (+m[3] % 12) + (m[6] === 'PM' ? 12 : 0);
  const date = `${year}-${pad(MONTHS.indexOf(m[1]) + 1)}-${pad(+m[2])}`,
    time = `${pad(hour)}:${m[4]}:${m[5] || '00'}`;
  const epoch = Date.parse(`${date}T${time}${m[7] === 'EST' ? '-05:00' : '-04:00'}`);
  if (!Number.isFinite(epoch)) return null;
  const actual = usClock(new Date(epoch)),
    timestamp = (date + time).replace(/[-:]/g, '');
  // Validate calendar dates and the supplied EST/EDT offset against New York.
  if (actual.timestamp !== timestamp) return null;
  return {
    epoch,
    date,
    timestamp,
    minute: hour * 60 + +m[4],
    zone: m[7],
    precision: m[5] === undefined ? 'minute' : 'second'
  };
}
function closeEnough(price, base, delta, percent) {
  return (
    Math.abs(price - base - delta) <= Math.max(0.02, price * 0.000001) &&
    Math.abs((price / base - 1) * 100 - percent) <= 0.03
  );
}
function validExtended(q, now = new Date()) {
  try {
    if (
      !q ||
      normalizeOverseas(q.symbol, 'us') !== q.symbol ||
      !['pre', 'post', 'overnight'].includes(q.phase) ||
      typeof q.name !== 'string' ||
      !q.name ||
      q.name.length > 100 ||
      q.source !== '新浪财经'
    )
      return false;
    if (
      ![q.price, q.basePrice, q.delta, q.percent, q.epoch].every(Number.isFinite) ||
      q.price <= 0 ||
      q.basePrice <= 0 ||
      number(q.priceText) !== q.price ||
      !closeEnough(q.price, q.basePrice, q.delta, q.percent)
    )
      return false;
    if (
      q.epoch > now.getTime() + 300000 ||
      now.getTime() - q.epoch > 7 * 86400000 ||
      !/^\d{14}$/.test(q.timestamp || '')
    )
      return false;
    const clock = usClock(new Date(q.epoch));
    const baseClock = usClock(new Date(q.baseEpoch));
    if (
      clock.timestamp !== q.timestamp ||
      clock.date !== q.date ||
      (q.phase !== 'overnight' && !clock.weekday) ||
      (q.tradingDate !== undefined && q.tradingDate !== clock.tradingDate) ||
      !/^\d{14}$/.test(q.regularTimestamp || '') ||
      !Number.isFinite(q.baseEpoch) ||
      baseClock.timestamp !== q.regularTimestamp ||
      !baseClock.weekday ||
      q.baseEpoch > q.epoch + (q.phase === 'post' ? 900000 : 0)
    )
      return false;
    normalizeDate(q.regularTimestamp.slice(0, 8));
    const regularMinute = timeToMinute(q.regularTimestamp.slice(8, 12));
    if (Number(q.regularTimestamp.slice(12)) > 59) return false;
    if (q.phase === 'overnight') {
      if (clock.phase !== 'overnight' || !clock.calendarCovered) return false;
      // 周日晚间已经属于周一交易日；基准必须是上一常规交易日的收盘。
      const previous = previousUsTradingDay(clock.tradingDate);
      const regularDate = `${q.regularTimestamp.slice(0, 4)}-${q.regularTimestamp.slice(4, 6)}-${q.regularTimestamp.slice(6, 8)}`;
      if (!previous || regularDate !== previous) return false;
      const closeMinute = baseClock.earlyClose ? 780 : 960;
      if (
        !['extendedReference', 'regularQuote'].includes(q.baseSource) ||
        number(q.baseSourceValue) !== q.basePrice ||
        regularMinute < 570 ||
        regularMinute > closeMinute + 15
      )
        return false;
      // 普通报价并不一定是收盘价；仅其时间达到收盘时才允许作为回退。
      // 扩展参考字段可独立作为基准，即使最后一笔常规成交早于收盘。
      return q.baseSource === 'extendedReference' || regularMinute >= closeMinute;
    }
    return q.phase === 'pre'
      ? clock.phase === 'pre' && q.regularTimestamp.slice(0, 8) < q.timestamp.slice(0, 8)
      : clock.minute >= (q.earlyClose ? 780 : 960) &&
          (!q.earlyClose || clock.earlyClose || !clock.calendarCovered) &&
          (clock.earlyClose ? clock.minute <= 1020 : clock.minute < US_NIGHT_START_MINUTE) &&
          !usMarketDay(clock.date).closed &&
          q.regularTimestamp.slice(0, 8) === q.timestamp.slice(0, 8) &&
          regularMinute >= 570 &&
          regularMinute <= 975;
  } catch {
    return false;
  }
}
function sinaCode(symbol) {
  return 'gb_' + normalizeOverseas(symbol, 'us').slice(2).toLowerCase().replaceAll('.', '$');
}
function parseExtended(text, symbols, now = new Date()) {
  const wanted = new Map(symbols.map((s) => [sinaCode(s), s])),
    quotes = new Map(),
    errors = new Map(),
    unavailable = new Set();
  for (const match of String(text).matchAll(/\bvar\s+hq_str_(gb_[a-z0-9_$]+)\s*=\s*"([^"\r\n]*)"\s*;/gi)) {
    const symbol = wanted.get(match[1].toLowerCase());
    if (!symbol) continue;
    const f = match[2].split(',');
    if (!f[24] || !((number(f[21]) ?? 0) > 0)) {
      unavailable.add(symbol);
      continue;
    }
    try {
      // Sina exposes an independent extended quote: price[21], percent[22],
      // change[23], NY trade time[24]. [3] is feed update time, not trade time.
      const sourceTime = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(f[3])
        ? Date.parse(f[3].replace(' ', 'T') + '+08:00')
        : NaN;
      if (
        !Number.isFinite(sourceTime) ||
        sourceTime > now.getTime() + 300000 ||
        new Date(sourceTime + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ') !== f[3]
      )
        throw new Error('盘前盘后来源时间无效');
      const year = new Date(sourceTime).getUTCFullYear();
      const candidates = [...new Set([Number(f[29]), year - 1, year, year + 1])]
        .map((y) => parseTime(f[24], y))
        .filter(
          (t): t is NonNullable<typeof t> =>
            t !== null && t.epoch <= sourceTime + 300000 && sourceTime - t.epoch < 7 * 86400000
        )
        .sort((a, b) => b.epoch - a.epoch);
      const time = candidates[0];
      if (!time) throw new Error('盘前盘后行情时间缺失或过期');
      const regular = [year - 1, year, year + 1]
        .map((y) => parseTime(f[25], y))
        .filter(
          (t): t is NonNullable<typeof t> =>
            t !== null &&
            t.epoch <= time.epoch + (time.minute >= 780 ? 900000 : 0) &&
            time.epoch - t.epoch < 7 * 86400000
        )
        .sort((a, b) => b.epoch - a.epoch)[0];
      if (!regular) throw new Error('无法确认常规收盘基准时间');
      const phase =
        time.minute >= 240 && time.minute < 570
          ? 'pre'
          : time.minute >= 780 && time.minute < US_NIGHT_START_MINUTE && time.date === regular.date
            ? 'post'
            : usClock(new Date(time.epoch)).phase === 'overnight'
              ? 'overnight'
              : null;
      if (!phase) throw new Error('该报价不属于可识别的扩展交易时段');
      const price = number(f[21]),
        delta = number(f[23]),
        percent = number(f[22]);
      // Existing pre/post observations suggest [35] carries an independent
      // reference; [1] is the regular headline price. Overnight coverage and
      // field semantics are not guaranteed by the provider.
      const base = [
        { source: 'extendedReference', value: f[35] },
        { source: 'regularQuote', value: f[1] }
      ].find(({ value }) => {
        const candidate = number(value);
        return candidate !== null && candidate > 0 && closeEnough(price, candidate, delta, percent);
      });
      const quote = {
        symbol,
        name: f[0].slice(0, 100),
        phase,
        price,
        priceText: f[21].replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1'),
        basePrice: number(base?.value),
        baseSource: base?.source,
        baseSourceValue: base?.value,
        delta,
        percent,
        date: time.date,
        tradingDate: usClock(new Date(time.epoch)).tradingDate,
        timestamp: time.timestamp,
        timePrecision: time.precision,
        epoch: time.epoch,
        zone: time.zone,
        regularTimestamp: regular.timestamp,
        baseEpoch: regular.epoch,
        earlyClose: phase === 'post' && time.minute < 960,
        source: '新浪财经'
      };
      if (!validExtended(quote, now)) throw new Error('扩展行情报价或收盘基准无法确认');
      quotes.set(symbol, quote);
    } catch (error) {
      errors.set(symbol, error.message);
    }
  }
  for (const symbol of symbols) if (!quotes.has(symbol) && !errors.has(symbol)) unavailable.add(symbol);
  return { quotes, errors, unavailable };
}
class UsExtendedProvider {
  declare request: (url: any, signal: any) => Promise<string>;

  constructor(
    request = async (url, signal) =>
      new TextDecoder('gb18030').decode(await requestBuffer(url, signal, { Referer: 'https://finance.sina.com.cn/' }))
  ) {
    this.request = request;
  }
  async load(symbols, signal, now = new Date()) {
    if (signal?.aborted) throw new Error('盘前盘后行情请求已取消');
    const quotes = new Map(),
      errors = new Map(),
      unavailable = new Set(),
      batches: string[][] = [];
    for (let i = 0; i < symbols.length; i += 50) batches.push(symbols.slice(i, i + 50));
    await Promise.all(
      batches.map(async (batch) => {
        try {
          const result = parseExtended(
            await this.request(`https://hq.sinajs.cn/list=${batch.map(sinaCode).join(',')}`, signal),
            batch,
            now
          );
          for (const [s, q] of result.quotes) quotes.set(s, q);
          for (const [s, e] of result.errors) errors.set(s, e);
          for (const s of result.unavailable) unavailable.add(s);
        } catch (error) {
          for (const s of batch) errors.set(s, error.message || '盘前盘后行情获取失败');
        }
      })
    );
    if (signal?.aborted) throw new Error('盘前盘后行情请求已取消');
    return { quotes, errors, unavailable };
  }
}
export {
  US_NIGHT_START_MINUTE,
  US_NIGHT_CALENDAR_START,
  UsExtendedProvider,
  usClock,
  parseTime,
  parseExtended,
  validExtended,
  sinaCode
};
