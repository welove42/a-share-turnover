const test = require('node:test'),
  assert = require('node:assert/strict');
const { regionalSessions, cashTiming, futureTiming } = require('../dist/features/ai/global-timing');
const { AnalysisEnvironment } = require('../dist/features/ai/environment');
const { AgentData } = require('../dist/features/ai/agent-data');
const { BUILTIN_INDICES } = require('../dist/features/global-indices/data');
const { ProfileStore } = require('../dist/features/ai/profile');
const { InterestStore } = require('../dist/features/ai/interests');
const { harness } = require('./vscode-mock.cts');
const NOW = Date.parse('2026-11-11T10:00:00Z');
const commodity = (code, time = NOW, price = 100) => ({
  code,
  price,
  priceText: String(price),
  percent: 1,
  delta: 1,
  previousClose: 99,
  open: 99,
  high: 101,
  low: 98,
  timestamp: time / 1000,
  date: new Date(time + 8 * 3600000).toISOString().slice(0, 10),
  time: new Date(time + 8 * 3600000).toISOString().slice(11, 19)
});
const globalQuote = (id) => ({
  ...BUILTIN_INDICES.find((q) => q.id === id),
  price: 20000,
  percent: 1,
  delta: 200,
  previousClose: 19800,
  open: 19900,
  high: 20100,
  low: 19800,
  timestamp: Date.parse('2026-11-10T21:00:00Z') / 1000,
  source: 'eastmoney',
  timestampKind: 'quote'
});

test('美日韩按各自时区标注，纽约夏令时和日本午休不误判，上一交易时段不冒充盘前', () => {
  for (const time of ['2026-11-11T10:00:00Z', '2026-07-08T09:00:00Z'])
    assert.equal(regionalSessions(new Date(time)).find((s) => s.id === 'us').phase, 'pre');
  const midday = regionalSessions(new Date('2026-11-11T03:00:00Z'));
  assert.equal(midday.find((s) => s.id === 'jp').phase, 'break');
  assert.equal(midday.find((s) => s.id === 'kr').phase, 'regular');
  const cash = cashTiming('100.NDX', Date.parse('2026-11-10T21:00:00Z') / 1000, new Date(NOW));
  assert.equal(cash.currentReference, false);
  assert.equal(cash.quoteLocalTime, '2026-11-10 16:00');
  assert.match(cash.usage, /不代表当前盘前/);
  assert.equal(futureTiming(NOW / 1000, new Date(NOW), false).currentReference, true);
  assert.equal(futureTiming(NOW / 1000 - 600, new Date(NOW), false).currentReference, false);
  assert.equal(futureTiming(NOW / 1000, new Date(NOW), true).currentReference, false);
  assert.match(futureTiming(NOW / 1000 + 60, new Date(NOW), false).usage, /不能确认时效/);
});

test('美股个股夜盘与美国现货指数分开标注，旧收盘指数不当作夜盘实时行情', () => {
  // 周日 21:10 美东时间，属于周一的夜盘交易日。
  const now = new Date('2026-12-07T02:10:00Z');
  const us = regionalSessions(now).find((s) => s.id === 'us');
  assert.equal(us.phase, 'closed');
  assert.equal(us.label, '常规时段外');
  assert.equal(us.stockPhase, 'overnight');
  assert.equal(us.stockTradingDate, '2026-12-07');
  assert.match(us.stockTiming, /现货指数.*报价时间/);
  const cash = cashTiming('100.NDX', Date.parse('2026-12-04T21:00:00Z') / 1000, now);
  assert.equal(cash.currentReference, false);
  assert.match(cash.usage, /不代表当前盘前\/盘后或个股夜盘走势/);
});

test('20点37分场外夜盘只标记个股可能交易，现货指数仍处于常规时段外', () => {
  const now = new Date('2026-12-07T01:37:00Z');
  const us = regionalSessions(now).find((s) => s.id === 'us');
  assert.equal(us.phase, 'closed');
  assert.equal(us.stockPhase, 'overnight');
  assert.equal(us.stockTradingDate, '2026-12-07');
  assert.match(us.stockTiming, /可能.*数据源/);
  assert.equal(cashTiming('100.NDX', now.getTime() / 1000, now).currentReference, false);
});

test('美国现货指数开盘后只将常规时段内的报价标为实时，冬令时和夏令时均适用', () => {
  // 日期分别为周一 09:30 美东时间，跨冬令时和夏令时。
  for (const open of ['2026-12-07T14:30:00Z', '2027-07-19T13:30:00Z']) {
    const now = new Date(Date.parse(open) + 20 * 1000);
    const preOpen = cashTiming('100.NDX', (Date.parse(open) - 1000) / 1000, now);
    const atOpen = cashTiming('100.NDX', Date.parse(open) / 1000, now);
    assert.equal(preOpen.currentReference, false, open);
    assert.match(preOpen.usage, /非当前常规时段/);
    assert.equal(atOpen.currentReference, true, open);
    assert.equal(cashTiming('100.NDX', Date.parse(open) / 1000, now, 'updated').currentReference, false);
  }
});

test('美国节假日和提前收盘后，现货指数报价只作为背景', () => {
  const holiday = new Date('2026-12-25T15:00:00Z'); // 圣诞节 10:00 ET
  const holidaySession = regionalSessions(holiday).find((s) => s.id === 'us');
  assert.equal(holidaySession.phase, 'closed');
  assert.equal(holidaySession.calendarCovered, true);
  assert.equal(cashTiming('100.NDX', holiday.getTime() / 1000, holiday).currentReference, false);

  const beforeClose = new Date('2026-12-24T17:59:30Z'); // 提前收盘日 12:59 ET
  assert.equal(regionalSessions(beforeClose).find((s) => s.id === 'us').phase, 'regular');
  assert.equal(cashTiming('100.NDX', beforeClose.getTime() / 1000, beforeClose).currentReference, true);
  const afterClose = new Date('2026-12-24T18:01:00Z'); // 13:01 ET，常规盘已结束
  assert.equal(regionalSessions(afterClose).find((s) => s.id === 'us').phase, 'post');
  const cash = cashTiming('100.NDX', beforeClose.getTime() / 1000, afterClose);
  assert.equal(cash.currentReference, false);
  assert.match(cash.usage, /仅作背景/);
  assert.doesNotMatch(cash.usage, /收盘/); // 12:59 报价不能自动认作 13:00 的收盘价。

  const holidayEveNight = regionalSessions(new Date('2026-12-25T02:00:00Z')).find((s) => s.id === 'us');
  assert.equal(holidayEveNight.phase, 'closed');
  assert.notEqual(holidayEveNight.stockPhase, 'overnight');
});

test('美国交易日历未覆盖时，即使工作日常规时段有新报价也不能判定实时', () => {
  const now = new Date('2029-01-01T15:00:00Z'); // 10:00 ET；元旦是否休市需查日历
  const us = regionalSessions(now).find((s) => s.id === 'us');
  assert.equal(us.phase, 'regular');
  assert.equal(us.calendarCovered, false);
  assert.match(us.basis, /未覆盖.*不能确认是否开市/);
  const cash = cashTiming('100.NDX', now.getTime() / 1000, now);
  assert.equal(cash.currentReference, false);
  assert.match(cash.usage, /未覆盖.*仅作背景/);
});

test('跨入未知日历年份的美股夜盘待确认，不能把现货指数当作实时', () => {
  for (const time of ['2029-01-01T02:00:00Z', '2029-01-01T05:30:00Z']) {
    // 2028-12-31 21:00 ET 和 2029-01-01 00:30 ET，候选交易日均为 2029-01-01。
    const now = new Date(time);
    const us = regionalSessions(now).find((s) => s.id === 'us');
    assert.equal(us.phase, 'closed', time);
    assert.equal(us.calendarCovered, false, time);
    assert.equal(us.stockPhase, 'unconfirmed', time);
    assert.equal(us.stockTradingDate, '2029-01-01', time);
    assert.match(us.stockTiming, /未覆盖.*待确认/);
    assert.equal(cashTiming('100.NDX', now.getTime() / 1000, now).currentReference, false);
  }
});

test('夏令时周日夜盘归属周一，现货指数仍在常规时段外', () => {
  const now = new Date('2027-07-19T01:30:00Z'); // 周日 21:30 ET
  const us = regionalSessions(now).find((s) => s.id === 'us');
  assert.equal(us.phase, 'closed');
  assert.equal(us.stockPhase, 'overnight');
  assert.equal(us.stockTradingDate, '2027-07-19');
  assert.equal(us.calendarCovered, true);
  assert.equal(cashTiming('100.NDX', now.getTime() / 1000, now).currentReference, false);
});

test('非交易时段的指数报价只作未确认背景，不声称是常规收盘价', () => {
  const cases = [
    // 周日美股个股夜盘的时间戳，不能断定是现货指数的收盘时间。
    ['2027-07-19T01:30:00Z', '2027-07-19T01:30:00Z'],
    // 休市日得到的报价时间，不能当成该日的收盘。
    ['2026-12-25T15:00:00Z', '2026-12-25T15:00:00Z'],
    // 美东 16:00 的报价没有单独的收盘标识，不能仅凭时钟认定收盘。
    ['2026-12-04T21:00:00Z', '2026-12-07T02:10:00Z']
  ];
  for (const [quoteTime, nowTime] of cases) {
    const cash = cashTiming('100.NDX', Date.parse(quoteTime) / 1000, new Date(nowTime), 'quote');
    assert.equal(cash.currentReference, false, quoteTime);
    assert.match(cash.usage, /未确认背景/);
    assert.doesNotMatch(cash.usage, /收盘/);
  }
});

test('当前或报价所在日历未覆盖，指数时效与交易时段均不能确认', () => {
  const cases = [
    // 当前日期已覆盖，但历史报价的 2025 年日历未覆盖。
    ['100.NDX', '2025-12-31T20:00:00Z', '2026-01-02T15:00:00Z', '美国'],
    // 日本 2028 年日历未覆盖，不能仅根据工作日 10:00 认为已开市。
    ['100.N225', '2028-01-03T01:00:00Z', '2028-01-03T01:00:00Z', '日本']
  ];
  for (const [id, quoteTime, nowTime, market] of cases) {
    const cash = cashTiming(id, Date.parse(quoteTime) / 1000, new Date(nowTime), 'quote');
    assert.equal(cash.currentReference, false, market);
    assert.match(cash.usage, new RegExp(market + '交易日历未覆盖'));
    assert.match(cash.usage, /未确认.*仅作背景/);
    assert.doesNotMatch(cash.usage, /收盘/);
  }
});

test('来源时间晚于本机时只能作为未确认背景', () => {
  const now = new Date('2026-12-07T15:00:00Z');
  const cash = cashTiming('100.NDX', now.getTime() / 1000 + 60, now, 'quote');
  assert.equal(cash.currentReference, false);
  assert.match(cash.usage, /晚于本机.*未确认背景/);
});

test('外围分析在夜盘保留现货背景，独立标记最新期货参考', async () => {
  const now = Date.parse('2026-12-07T02:10:00Z');
  const env = new AnalysisEnvironment({
    now: () => new Date(now),
    globalProvider: {
      load: async (ids) => ({
        quotes: new Map(
          ids.map((id) => [id, { ...globalQuote(id), timestamp: Date.parse('2026-12-04T21:00:00Z') / 1000 }])
        )
      })
    },
    commodityProvider: {
      load: async (codes) => ({
        quotes: new Map(codes.map((code) => [code, commodity(code, now)])),
        errors: new Map()
      })
    }
  });
  const result = await env.load('sh600519', undefined, undefined, ['global'], { region: 'us' });
  const session = result.globalMarkets.sessions.find((item) => item.id === 'us');
  const cash = result.globalMarkets.quotes.find((item) => item.id === '100.NDX');
  const future = result.globalMarkets.futures.find((item) => item.code === 'NQ');
  assert.equal(session.phase, 'closed');
  assert.equal(session.stockPhase, 'overnight');
  assert.equal(cash.currentReference, false);
  assert.match(cash.usage, /未确认背景/);
  assert.doesNotMatch(cash.usage, /收盘/);
  assert.equal(future.currentReference, true);
  assert.match(future.usage, /不等于现货指数或个股/);
});

test('每次外围查询更新期货，保留现货原时间；失败缓存不可标为当前信号', async () => {
  let now = NOW,
    fail = false,
    count = 0;
  const env = new AnalysisEnvironment({
    now: () => new Date(now),
    globalProvider: { load: async (ids) => ({ quotes: new Map(ids.map((id) => [id, globalQuote(id)])) }) },
    commodityProvider: {
      load: async (codes) => {
        count++;
        return {
          quotes: fail ? new Map() : new Map(codes.map((code) => [code, commodity(code, now, count + 100)])),
          errors: new Map()
        };
      }
    }
  });
  const one = await env.load('sh600519', undefined, undefined, ['global']);
  assert.equal(one.globalMarkets.futures.length, 2);
  assert.equal(one.globalMarkets.sessions.length, 3);
  assert.equal(one.globalMarkets.futures[0].currentReference, true);
  assert.equal(one.globalMarkets.quotes[0].currentReference, false);
  const old = one.globalMarkets.futures[0].timestamp;
  now += 1000;
  const two = await env.load('sh600519', undefined, undefined, ['global']);
  assert.equal(count, 2);
  assert.ok(two.globalMarkets.futures[0].timestamp > old);
  assert.equal(two.globalMarkets.quotes[0].timestamp, one.globalMarkets.quotes[0].timestamp);
  fail = true;
  now += 1000;
  const three = await env.load('sh600519', undefined, undefined, ['global']);
  assert.equal(three.globalMarkets.futures[0].fetchFailed, true);
  assert.equal(three.globalMarkets.futures[0].currentReference, false);
  assert.equal(three.globalMarkets.futures[0].timestamp, two.globalMarkets.futures[0].timestamp);
});

test('普通追问不刷新或重发外围，显式工具查询才取新报价，失败缓存不伪装实时', async () => {
  let now = NOW,
    fail = false,
    count = 0;
  const source = {
    quoteProvider: {
      load: async (ids) => ({
        quotes: new Map(ids.map((symbol) => [symbol, { symbol, price: 10, timestamp: '20261111180000' }]))
      })
    },
    chartProvider: { load: async () => ({ bars: [] }) },
    environment: {
      load: async (_s, _sig, _name, parts) => {
        if (parts.includes('global')) {
          count++;
          if (fail) throw Error('offline');
          return {
            globalMarkets: {
              checkedAt: new Date(now).toISOString(),
              quotes: [globalQuote('100.NDX')],
              futures: [{ code: 'NQ', price: 100 + count, timestamp: now / 1000, currentReference: true }]
            }
          };
        }
        return { market: { amount: 10 }, sectors: { industry: '测试', rows: [] } };
      }
    }
  };
  const data = new AgentData(source, () => now),
    signal = new AbortController().signal;
  const previous = {
    capturedAt: new Date(NOW - 3600000).toISOString(),
    notes: [],
    quote: { price: 10 },
    timeframes: {},
    globalMarkets: { quotes: [], futures: [] }
  };
  const prepared = await data.prepare('sh600519', previous, '现在外围怎么样', signal);
  assert.equal(prepared.globalMarkets, undefined);
  assert.equal(count, 0); // 此时交给模型选择区域与工具，而非宿主固定打包所有外围。
  const one = await data.execute('get_environment', { scope: 'global', region: 'us' }, 'sh600519', signal);
  now += 1000;
  const two = await data.execute('get_environment', { scope: 'global', region: 'us' }, 'sh600519', signal);
  assert.equal(count, 2);
  assert.equal(two.globalMarkets.futures[0].price, 102);
  await data.prepare('sh600519', { ...previous, ...two }, '解释一下MACD是什么意思', signal);
  assert.equal(count, 2);
  fail = true;
  now += 1000;
  const three = await data.execute('get_environment', { scope: 'global', region: 'us' }, 'sh600519', signal);
  assert.equal(three.globalMarkets.fetchFailed, true);
  assert.equal(three.globalMarkets.futures[0].currentReference, false);
  assert.equal(three.globalMarkets.futures[0].timestamp, two.globalMarkets.futures[0].timestamp);
});

test('旧画像迁移为单一全局档案，持仓独立存储；切股或修改本股成本不改变全局偏好', async () => {
  const h = harness();
  h.store.set('ai.profile.v1', {
    risk: 'conservative',
    horizon: 'long',
    goal: '控制回撤',
    initialized: true,
    updatedAt: '2026-11-11',
    observation: '仅分析茅台',
    holdings: { sh600519: { status: 'held', cost: 1500, exposure: 10, at: '2026-11-11', confirmed: true } }
  });
  const store = new ProfileStore(h.context.globalState);
  assert.equal(store.forAnalysis().observation, undefined);
  assert.equal(store.positionForAnalysis('sh600519').cost, 1500);
  const profile = store.forAnalysis();
  await store.editHolding({ status: 'held', cost: 50, exposure: 5 }, 'sz002475');
  assert.deepEqual(store.forAnalysis(), profile);
  assert.equal(h.store.get('ai.profile.v1').holdings, undefined);
  assert.equal(h.store.get('ai.positions.v1').sh600519.cost, 1500);
  assert.equal(new ProfileStore(h.context.globalState).positionForAnalysis('sz002475').cost, 50);
  await store.clear();
  assert.equal(store.positionForAnalysis('sh600519').cost, 1500);
  assert.equal(store.read().risk, 'unknown');
});

test('关注股票、板块、周期跨标的聚合进同一画像，无行业数据时不猜测归属', async () => {
  const h = harness(),
    interests = new InterestStore(
      h.context.globalState,
      () => true,
      () => NOW
    );
  interests.noteSector('sh600519', '白酒');
  interests.noteSector('sz002475', '消费电子');
  interests.record('sh600519', 'open');
  interests.record('sz002475', 'open');
  interests.record('sh600519', 'period', 'monthly');
  interests.record('sz002475', 'period', 'weekly');
  const global = interests.globalSummary(['sh600519', 'sz002475', 'sh601138']);
  assert.equal(global.stocks.length, 3);
  assert.equal(global.stocks[2].industry, '未知');
  assert.equal(global.periods.length, 2);
  assert.equal(global.currentSymbol, undefined);
  const store = new ProfileStore(h.context.globalState);
  await store.noteInterests(global);
  assert.equal(store.forAnalysis().interests.sectors.length, 2);
  assert.equal(store.forAnalysis(false).interests, undefined);
  await store.edit({ risk: 'balanced', horizon: 'mixed', goal: '关注科技产业' });
  assert.equal(store.forAnalysis().interests.stocks.length, 3);
  assert.equal(store.forAnalysis().scope, 'user');
  h.store.set('ai.profile.v1', { ...store.read(), interests: { scope: 'user', stocks: [null], sectors: [] } });
  const restored = new ProfileStore(h.context.globalState);
  assert.equal(restored.forAnalysis().interests, undefined);
  assert.equal(restored.read().goal, '关注科技产业');
});
