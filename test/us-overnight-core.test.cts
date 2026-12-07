'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  usClock,
  parseExtended,
  parseTime,
  validExtended,
  sinaCode
} = require('../dist/features/watchlist/overseas/extended-session.js');
const { usMarketDay, previousUsTradingDay } = require('../dist/features/watchlist/overseas/us-calendar.js');

function clock(iso) {
  return usClock(new Date(iso));
}

function quoteLine({
  extendedTime = 'Dec 06 09:10PM EST',
  regularTime = 'Dec 04 04:00PM EST',
  update = '2026-12-07 10:10:00',
  base = '100',
  closeReference = base,
  price = '102',
  delta = '2',
  percent = '2'
} = {}) {
  const fields = Array(36).fill('0');
  fields[0] = '苹果';
  fields[1] = base;
  fields[3] = update;
  fields[21] = price;
  fields[22] = percent;
  fields[23] = delta;
  fields[24] = extendedTime;
  fields[25] = regularTime;
  fields[29] = '2026';
  fields[35] = closeReference;
  return `var hq_str_${sinaCode('usAAPL')}="${fields.join(',')}";`;
}

test('场外夜盘可从20点开始，周日晚上属于周一交易日', () => {
  assert.equal(clock('2026-11-30T02:00:00Z').phase, 'overnight');
  assert.equal(clock('2026-12-07T00:59:00Z').phase, 'closed');
  assert.equal(clock('2026-12-07T01:00:00Z').phase, 'overnight');
  assert.equal(clock('2026-12-07T01:59:00Z').phase, 'overnight');
  const sunday = clock('2026-12-07T02:00:00Z');
  assert.equal(sunday.date, '2026-12-06');
  assert.equal(sunday.tradingDate, '2026-12-07');
  assert.equal(sunday.phase, 'overnight');
  assert.equal(sunday.polling, false);
  assert.equal(sunday.quotePolling, true);
  const monday = clock('2026-12-07T05:00:00Z');
  assert.equal(monday.date, '2026-12-07');
  assert.equal(monday.tradingDate, '2026-12-07');
  assert.equal(monday.phase, 'overnight');
  assert.equal(clock('2026-12-07T08:59:00Z').phase, 'overnight');
  assert.equal(clock('2026-12-07T09:00:00Z').phase, 'pre');
  assert.equal(clock('2026-12-12T01:02:00Z').phase, 'closed');
  assert.equal(clock('2026-12-12T02:00:00Z').phase, 'closed');
  assert.equal(clock('2026-12-13T02:00:00Z').phase, 'closed');
});

test('纽约夏令时使用当地时间，场外夜盘和交易所夜盘均可查询', () => {
  assert.equal(clock('2027-07-18T23:59:00Z').phase, 'closed');
  assert.equal(clock('2027-07-19T00:00:00Z').phase, 'overnight');
  assert.equal(clock('2027-07-19T00:59:00Z').phase, 'overnight');
  assert.equal(clock('2027-07-19T01:00:00Z').phase, 'overnight');
  assert.equal(clock('2027-07-19T01:00:00Z').tradingDate, '2027-07-19');
  assert.equal(clock('2027-07-19T07:59:00Z').phase, 'overnight');
  assert.equal(clock('2027-07-19T08:00:00Z').phase, 'pre');
  assert.equal(clock('2027-07-20T00:00:00Z').quotePolling, true);
  assert.equal(clock('2027-07-20T00:02:00Z').quotePolling, true);
  assert.equal(clock('2027-07-20T01:00:00Z').phase, 'overnight');
});

test('跳过休市日前夜盘，节假日后的首个交易日恢复；提前收盘后17点停市', () => {
  assert.equal(clock('2026-12-24T02:00:00Z').tradingDate, '2026-12-24');
  assert.equal(clock('2026-12-24T17:59:00Z').phase, 'regular');
  assert.equal(clock('2026-12-24T18:00:00Z').phase, 'post');
  assert.equal(clock('2026-12-24T22:00:00Z').phase, 'closed');
  assert.equal(clock('2026-12-24T22:02:00Z').quotePolling, false);
  assert.equal(clock('2026-12-25T02:00:00Z').phase, 'closed');
  assert.equal(clock('2026-12-25T15:00:00Z').phase, 'closed');
  assert.equal(clock('2026-12-28T02:00:00Z').tradingDate, '2026-12-28');
  assert.equal(clock('2027-01-01T02:00:00Z').phase, 'closed');
  assert.equal(clock('2027-01-18T02:00:00Z').phase, 'closed');
  assert.equal(clock('2027-01-19T02:00:00Z').tradingDate, '2027-01-19');
  assert.equal(previousUsTradingDay('2026-12-28'), '2026-12-24');
  assert.equal(usMarketDay('2028-01-03').closed, false);
  assert.equal(clock('2029-01-02T02:00:00Z').phase, 'closed');
  assert.equal(clock('2029-01-02T02:00:00Z').calendarCovered, false);
});

test('解析夜盘真实成交时间与交易日，允许周日时间并在跨午夜时保持同一交易日', () => {
  const sundayNow = new Date('2026-12-07T02:10:00Z');
  const sunday = parseExtended(quoteLine(), ['usAAPL'], sundayNow).quotes.get('usAAPL');
  assert.equal(parseTime('Dec 06 09:10PM EST', 2026).epoch, sundayNow.getTime());
  assert.equal(sunday.phase, 'overnight');
  assert.equal(sunday.date, '2026-12-06');
  assert.equal(sunday.tradingDate, '2026-12-07');
  assert.equal(sunday.regularTimestamp, '20261204160000');
  assert.equal(sunday.basePrice, 100);
  assert.equal(sunday.epoch, sundayNow.getTime());
  assert.equal(validExtended(sunday, sundayNow), true);
  assert.equal(validExtended({ ...sunday, tradingDate: '2026-12-06' }, sundayNow), false);
  const mondayNow = new Date('2026-12-07T05:15:00Z');
  const monday = parseExtended(
    quoteLine({ extendedTime: 'Dec 07 12:15AM EST', update: '2026-12-07 13:15:00' }),
    ['usAAPL'],
    mondayNow
  ).quotes.get('usAAPL');
  assert.equal(monday.phase, 'overnight');
  assert.equal(monday.tradingDate, sunday.tradingDate);
  assert.equal(monday.date, '2026-12-07');
});

test('场外时段20点37分的有效夜盘行情归入下一交易日', () => {
  const now = new Date('2026-12-07T01:37:00Z');
  const quote = parseExtended(
    quoteLine({ extendedTime: 'Dec 06 08:37PM EST', update: '2026-12-07 09:37:00' }),
    ['usAAPL'],
    now
  ).quotes.get('usAAPL');
  assert.equal(quote.phase, 'overnight');
  assert.equal(quote.tradingDate, '2026-12-07');
  assert.equal(quote.regularTimestamp, '20261204160000');
  assert.equal(validExtended(quote, now), true);
});

test('普通交易日盘后和夜盘在20点准确交接，旧的误分类缓存不再通过校验', () => {
  const cases = [
    ['Dec 07 07:59:59PM EST', '2026-12-08 08:59:59', '2026-12-08T00:59:59Z', 'post', '2026-12-07'],
    ['Dec 07 08:00PM EST', '2026-12-08 09:00:00', '2026-12-08T01:00:00Z', 'overnight', '2026-12-08'],
    ['Dec 07 08:00:30PM EST', '2026-12-08 09:00:30', '2026-12-08T01:00:30Z', 'overnight', '2026-12-08'],
    ['Dec 07 08:01PM EST', '2026-12-08 09:01:00', '2026-12-08T01:01:00Z', 'overnight', '2026-12-08']
  ];
  for (const [extendedTime, update, instant, phase, tradingDate] of cases) {
    const now = new Date(instant);
    const quote = parseExtended(
      quoteLine({ extendedTime, regularTime: 'Dec 07 04:00PM EST', update }),
      ['usAAPL'],
      now
    ).quotes.get('usAAPL');
    assert.ok(quote, extendedTime);
    assert.equal(quote.phase, phase, extendedTime);
    assert.equal(quote.tradingDate, tradingDate, extendedTime);
    assert.equal(validExtended(quote, now), true, extendedTime);
    if (phase === 'overnight') assert.equal(validExtended({ ...quote, phase: 'post' }, now), false);
  }
});

test('夜盘拒绝错误交易日或并非收盘的参考价，支持假期前提前收盘基准', () => {
  const now = new Date('2026-12-07T02:10:00Z');
  for (const regularTime of ['Dec 03 04:00PM EST', 'Dec 04 08:00AM EST', 'Dec 06 04:00PM EST']) {
    assert.equal(parseExtended(quoteLine({ regularTime }), ['usAAPL'], now).quotes.size, 0);
  }
  assert.equal(
    parseExtended(quoteLine({ regularTime: 'Dec 04 02:00PM EST' }), ['usAAPL'], now).quotes.size,
    1
  );
  assert.equal(parseExtended(quoteLine({ percent: '7' }), ['usAAPL'], now).quotes.size, 0);
  const afterHoliday = new Date('2026-12-28T02:10:00Z');
  const early = parseExtended(
    quoteLine({
      extendedTime: 'Dec 27 09:10PM EST',
      regularTime: 'Dec 24 01:00PM EST',
      update: '2026-12-28 10:10:00'
    }),
    ['usAAPL'],
    afterHoliday
  ).quotes.get('usAAPL');
  assert.equal(early.phase, 'overnight');
  assert.equal(early.tradingDate, '2026-12-28');
  assert.equal(early.regularTimestamp, '20261224130000');
});

test('夜盘独立参考优先；普通报价仅可在常规收盘后作为回退', () => {
  const now = new Date('2026-12-07T02:10:00Z');
  const parse = (options) => parseExtended(quoteLine(options), ['usAAPL'], now).quotes.get('usAAPL');
  const independent = parse({ regularTime: 'Dec 04 02:00PM EST', base: '95', closeReference: '100' });
  assert.equal(independent.basePrice, 100);
  assert.equal(independent.baseSource, 'extendedReference');
  assert.equal(independent.baseSourceValue, '100');
  assert.equal(parse({ regularTime: 'Dec 04 02:00PM EST', closeReference: '0' }), undefined);
  assert.equal(parse({ regularTime: 'Dec 04 03:59PM EST', closeReference: '0' }), undefined);
  const fallback = parse({ regularTime: 'Dec 04 04:00PM EST', closeReference: '0' });
  assert.equal(fallback.basePrice, 100);
  assert.equal(fallback.baseSource, 'regularQuote');
  assert.equal(fallback.baseSourceValue, '100');
  assert.ok(parse({ regularTime: 'Dec 04 04:01PM EST', closeReference: '0' }));
  assert.equal(parse({ regularTime: 'Dec 04 04:16PM EST', closeReference: '0' }), undefined);
});

test('提前收盘日按13点验证普通报价的基准时间，并在恢复缓存时检查来源证据', () => {
  const now = new Date('2026-12-28T02:10:00Z');
  const parse = (options) =>
    parseExtended(
      quoteLine({
        extendedTime: 'Dec 27 09:10PM EST',
        update: '2026-12-28 10:10:00',
        ...options
      }),
      ['usAAPL'],
      now
    ).quotes.get('usAAPL');
  const independent = parse({ regularTime: 'Dec 24 12:30PM EST' });
  assert.equal(independent.baseSource, 'extendedReference');
  assert.equal(parse({ regularTime: 'Dec 24 12:59PM EST', closeReference: '0' }), undefined);
  const fallback = parse({ regularTime: 'Dec 24 01:00PM EST', closeReference: '0' });
  assert.equal(fallback.baseSource, 'regularQuote');
  assert.equal(validExtended(fallback, now), true);
  assert.equal(validExtended({ ...fallback, baseSource: undefined }, now), false);
  assert.equal(validExtended({ ...fallback, baseSource: 'unknown' }, now), false);
  assert.equal(validExtended({ ...fallback, baseSourceValue: '95' }, now), false);
  assert.equal(validExtended({ ...fallback, baseSourceValue: undefined }, now), false);
  assert.equal(validExtended({ ...independent, baseSource: undefined }, now), false);
});

test('有日历时不能将普通交易日午后的报价伪装为提前收盘，也不能超出提前收盘日的盘后时段', () => {
  const regularDay = parseExtended(
    quoteLine({
      extendedTime: 'Dec 04 01:30PM EST',
      regularTime: 'Dec 04 01:00PM EST',
      update: '2026-12-05 02:30:00'
    }),
    ['usAAPL'],
    new Date('2026-12-04T18:30:00Z')
  );
  assert.equal(regularDay.quotes.size, 0);

  const afterEarlyClose = parseExtended(
    quoteLine({
      extendedTime: 'Dec 24 05:01PM EST',
      regularTime: 'Dec 24 01:00PM EST',
      update: '2026-12-25 06:01:00'
    }),
    ['usAAPL'],
    new Date('2026-12-24T22:01:00Z')
  );
  assert.equal(afterEarlyClose.quotes.size, 0);
});

test('已有盘前缓存没有基准来源字段时依旧可用', () => {
  const now = new Date('2026-12-07T12:10:00Z');
  const quote = parseExtended(
    quoteLine({
      extendedTime: 'Dec 07 07:10AM EST',
      regularTime: 'Dec 04 04:00PM EST',
      update: '2026-12-07 20:10:00'
    }),
    ['usAAPL'],
    now
  ).quotes.get('usAAPL');
  const legacy = { ...quote };
  delete legacy.baseSource;
  delete legacy.baseSourceValue;
  delete legacy.tradingDate;
  assert.equal(legacy.phase, 'pre');
  assert.equal(validExtended(legacy, now), true);
});
