'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');
function setup() {
  const h = harness({
    'aShareTurnover.stockAlerts.mode': 'whenVisible',
    'aShareTurnover.stockAlerts.rapid.enabled': false,
    'aShareTurnover.stockAlerts.limitEvents': false
  });
  const { StockAlerts } = h.load('../dist/features/watchlist/alerts.js');
  const notices = [];
  h.api.window.showWarningMessage = (text) => {
    notices.push(text);
    return Promise.resolve();
  };
  const now = new Date('2026-11-04T10:30:00+08:00');
  const q = {
    symbol: 'sh600105',
    name: '测试股',
    price: 12,
    priceText: '12.00',
    previousClose: 10,
    delta: 2,
    percent: 20,
    date: '2026-11-04',
    timestamp: '20261104103000'
  };
  const stocks = {
    config: { symbols: ['sh600105'], closedDates: [] },
    paused: false,
    quotes: new Map(),
    stale: () => false,
    provider: { load: async () => ({ quotes: new Map(), errors: new Map() }) },
    overseas: { symbols: { hk: [], us: [] }, quotes: new Map(), stale: () => false, request: async () => '' }
  };
  return { h, StockAlerts, notices, now, q, stocks };
}
test('按目标价和日涨跌幅提醒，并按交易日去重', () => {
  const s = setup();
  s.h.store.set('stockPriceAlertsV1', { sh600105: { upper: 11, rise: 15 } });
  const c = new s.StockAlerts(s.h.context, s.stocks, { now: () => s.now });
  c.check([s.q], 'a');
  assert.equal(s.notices.length, 1);
  assert.match(s.notices[0], /到价达到上限 11/);
  assert.match(s.notices[0], /日涨幅达到 15%/);
  c.check([s.q], 'a');
  assert.equal(s.notices.length, 1);
  c.dispose();
});
test('无新鲜行情不触发价格提醒', () => {
  const s = setup();
  s.h.store.set('stockPriceAlertsV1', { sh600105: { lower: 9, fall: 10 } });
  const c = new s.StockAlerts(s.h.context, s.stocks, { now: () => s.now });
  c.check([{ ...s.q, price: 8, percent: -20, date: '2026-11-03' }], 'a');
  assert.equal(s.notices.length, 0);
  c.dispose();
});
