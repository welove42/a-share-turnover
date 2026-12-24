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
  assert.match(s.notices[0], /股价涨到 11 元/);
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

async function edit(s, c, element = s.q.symbol) {
  await c.configure(element);
  const panel = s.h.panels.at(-1),
    web = panel.webview;
  const token = web.html.match(/data-token="([a-f\d]+)"/)[1];
  const send = async (type, data = {}) => {
    web.receive.fire({ type, token, ...data });
    await new Promise((resolve) => setImmediate(resolve));
    return web.messages.at(-1);
  };
  const init = await send('ready');
  return { panel, web, send, init };
}
test('右键直接展示四个条件，取消不保存、保存失败保留原规则，重复保存不重复提醒', async (t) => {
  const s = setup(),
    api = s.h.api.window;
  const c = new s.StockAlerts(s.h.context, s.stocks, { now: () => s.now });
  t.after(() => c.dispose());
  api.showQuickPick = api.showInputBox = async () => assert.fail('不应串行追问');
  s.stocks.quotes.set(s.q.symbol, s.q);
  const { panel, web, send, init } = await edit(s, c, { kind: 'stock', symbol: s.q.symbol });
  assert.equal(panel.title, '测试股 · 价格提醒');
  assert.deepEqual(init.rule, {});
  assert.equal(init.context.quote.price, 12);
  assert.equal(init.context.quote.fresh, true);
  for (const id of ['upper', 'lower', 'rise', 'fall']) assert.ok(web.html.includes('id="' + id + '"'));
  assert.match(web.html, /price-alert.js/);
  assert.match(web.html, /default-src 'none'/);
  assert.doesNotMatch(web.html, /sh600105/);
  assert.equal((await send('save', { rule: { upper: 11 } })).type, 'saved');
  c.check([s.q], 'a');
  await send('save', { rule: { upper: 11 } });
  c.check([s.q], 'a');
  assert.equal(s.notices.length, 1);
  await c.configure(s.q.symbol);
  assert.equal(s.h.panels.length, 1);
  assert.equal(panel.revealCalls, 1);
  await send('cancel');
  assert.ok(panel.disposed);
  const next = await edit(s, c);
  assert.deepEqual(next.init.rule, { upper: 11 });
  assert.deepEqual(next.init.context.sent, ['upper']);
  s.h.context.globalState.update = async () => {
    throw Error('disk');
  };
  const failure = await next.send('save', { rule: { upper: 20 } });
  assert.match(failure.message, /保存失败/);
  assert.equal(c.rules[s.q.symbol].upper, 11);
  assert.deepEqual(s.h.store.get('stockPriceAlertsV1'), { sh600105: { upper: 11 } });
});
test('多条件一次提交，清除只作用于该股，拒绝畸形、越界、伪造和自选已移除后的消息', async (t) => {
  const s = setup();
  s.h.store.set('stockPriceAlertsV1', { usNVDA: { lower: 90 }, sh600105: { upper: 15 } });
  const c = new s.StockAlerts(s.h.context, s.stocks, { now: () => s.now });
  t.after(() => c.dispose());
  const { send, web } = await edit(s, c);
  const rule = { upper: 13.01, lower: 10, rise: 3, fall: 5 };
  assert.equal((await send('save', { rule })).type, 'saved');
  for (const bad of [
    undefined,
    null,
    [],
    {},
    { upper: 0 },
    { rise: 1001 },
    { fall: -1 },
    { lower: 'empty' },
    { upper: 12, lower: 12 },
    { upper: 9, lower: 12 },
    { bad: 8 },
    { upper: Infinity }
  ]) {
    assert.equal((await send('save', { rule: bad })).type, 'error');
    assert.deepEqual(s.h.store.get('stockPriceAlertsV1').sh600105, rule);
  }
  const count = web.messages.length;
  await send('save', { token: 'xxx', rule: { upper: 80 } });
  assert.equal(web.messages.length, count);
  assert.deepEqual(s.h.store.get('stockPriceAlertsV1').sh600105, rule);
  assert.equal((await send('save', { clear: true, rule: {} })).type, 'saved');
  assert.deepEqual(s.h.store.get('stockPriceAlertsV1'), { usNVDA: { lower: 90 } });
  s.stocks.config.symbols = [];
  await c.tick();
  assert.equal(web.messages.at(-1).context.available, false);
  assert.match((await send('save', { rule })).message, /移出自选/);
  assert.deepEqual(s.h.store.get('stockPriceAlertsV1'), { usNVDA: { lower: 90 } });
});
test('命令面板只选择一次自选，显示已配置项，港美股分别使用对应币种及常规盘行情', async (t) => {
  const s = setup();
  s.h.store.set('stockPriceAlertsV1', { usNVDA: { lower: 99, fall: 6 }, hk00700: { upper: 300 } });
  s.stocks.overseas.symbols = { hk: ['hk00700'], us: ['usNVDA'] };
  s.stocks.overseas.quotes.set('usNVDA', { ...s.q, symbol: 'usNVDA', name: '英伟达', price: 110, priceText: '110.00' });
  s.stocks.overseas.displayInfo = () => assert.fail('不应使用夜盘价');
  const c = new s.StockAlerts(s.h.context, s.stocks, { now: () => s.now });
  t.after(() => c.dispose());
  let picks = 0;
  s.h.api.window.showQuickPick = async (items) => {
    picks++;
    const us = items.find((e) => e.symbol === 'usNVDA');
    assert.match(us.detail, /99 美元/);
    assert.match(items.find((e) => e.symbol === 'hk00700').detail, /300 港元/);
    return us;
  };
  await c.configure();
  const web = s.h.panels[0].webview;
  web.receive.fire({ type: 'ready', token: web.html.match(/data-token="([a-f\d]+)"/)[1] });
  assert.equal(picks, 1);
  assert.equal(web.messages[0].context.unit, '美元');
  assert.equal(web.messages[0].context.quote.price, 110);
  assert.equal(web.messages[0].context.quote.fresh, false);
  const hk = await edit(s, c, { kind: 'overseasStock', market: 'hk', symbol: 'hk00700' });
  assert.equal(hk.init.context.unit, '港元');
  assert.equal(hk.init.context.quote, null);
  await hk.send('save', { rule: { upper: 315 } });
  assert.equal(s.h.store.get('stockPriceAlertsV1').usNVDA.lower, 99);
  assert.equal(s.h.store.get('stockPriceAlertsV1').hk00700.upper, 315);
  c.setHidden(true);
  assert.ok(s.h.panels.every((panel) => panel.disposed));
  await hk.send('save', { rule: { upper: 350 } });
  assert.equal(s.h.store.get('stockPriceAlertsV1').hk00700.upper, 315);
});
test('编辑期间行情变化仅更新参考信息，行情暂停与总开关有明确入口，不主动发请求', async (t) => {
  const s = setup();
  s.stocks.quotes.set(s.q.symbol, s.q);
  s.stocks.provider.load = async () => assert.fail('不应请求行情');
  let opens = 0;
  s.stocks.togglePause = async () => {
    s.stocks.paused = !s.stocks.paused;
  };
  const c = new s.StockAlerts(s.h.context, s.stocks, { now: () => s.now, openSettings: () => opens++ });
  t.after(() => c.dispose());
  const { web, send } = await edit(s, c);
  await c.tick();
  const before = web.messages.length;
  await c.tick();
  assert.equal(web.messages.length, before);
  s.stocks.quotes.set(s.q.symbol, { ...s.q, price: 12.5, priceText: '12.50' });
  await c.tick();
  assert.equal(web.messages.at(-1).type, 'context');
  assert.equal(web.messages.at(-1).context.quote.price, 12.5);
  assert.ok(!('rule' in web.messages.at(-1)));
  await s.h.api.workspace.getConfiguration('aShareTurnover').update('stockAlerts.mode', 'never');
  assert.equal(web.messages.at(-1).context.mode, 'never');
  await send('settings');
  assert.equal(opens, 1);
  s.stocks.paused = true;
  await c.tick();
  assert.ok(web.messages.at(-1).context.paused);
  await send('resume');
  assert.equal(s.stocks.paused, false);
  await send('resume');
  assert.equal(s.stocks.paused, false);
});
test('不同窗口对同一条件作出变更后，旧页面不能覆盖新规则', async (t) => {
  const s = setup();
  const c = new s.StockAlerts(s.h.context, s.stocks, { now: () => s.now });
  t.after(() => c.dispose());
  const { send } = await edit(s, c);
  s.h.store.set('stockPriceAlertsV1', { [s.q.symbol]: { rise: 8 } });
  const reply = await send('save', { rule: { fall: 2 } });
  assert.match(reply.message, /其他窗口/);
  assert.deepEqual(s.h.store.get('stockPriceAlertsV1'), { [s.q.symbol]: { rise: 8 } });
});
test('目标价和百分比快捷设置保留 ETF 精度，跌幅支持正数、负数与百分号', () => {
  const {
    priceDecimals,
    presetPrice,
    parseThreshold,
    ruleError,
    alertMatches
  } = require('../dist/shared/price-alerts.js');
  assert.equal(presetPrice(51.02, 3, 2), '52.55');
  assert.equal(presetPrice(51.02, -3, 2), '49.49');
  assert.equal(presetPrice(0.841, 3, priceDecimals('0.841')), '0.866');
  assert.equal(presetPrice(0.01, -3, 2), '');
  for (const value of ['5', '-5%', '−5', '5％']) assert.equal(parseThreshold('fall', value), 5);
  for (const value of ['0', '-1', '15%', '1e5', '12x', '0x12', '..5'])
    assert.ok(ruleError('upper', parseThreshold('upper', value)));
  assert.equal(parseThreshold('rise', '+2.75%'), 2.75);
  assert.equal(alertMatches('fall', 3, 11, -3), true);
  assert.equal(alertMatches('upper', 11, 11, 0), true);
  assert.equal(alertMatches('lower', 11, 12, 1), false);
});
test('跨市场定位可在侧栏选中和打开图表，不请求新行情', async () => {
  const h = harness();
  const hits = [],
    element = (symbol) => ({ symbol });
  const target = {
    config: { symbols: ['sh600105'] },
    quotes: new Map(),
    element,
    overseas: { symbols: { hk: ['hk00700'], us: ['usNVDA'] }, quotes: new Map(), element, displayInfo: () => ({}) },
    tree: { reveal: async (item) => hits.push(item.symbol) }
  };
  h.api.commands = { executeCommand: async (name, symbol) => hits.push([name, symbol]) };
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
  let choice = [1, 0, 2, 1];
  h.api.window.showQuickPick = async (items, options) => {
    if (items.length === 3) assert.equal(options.matchOnDescription, true);
    return items[choice.shift()];
  };
  await WatchlistController.prototype.locateWatchlist.call(target);
  await WatchlistController.prototype.locateWatchlist.call(target);
  assert.deepEqual(hits, ['hk00700', ['welove42.aShareTurnover.stocks.openChart', 'usNVDA']]);
});

test('盘前只显示已确认的昨收参考，不展示上个交易日的涨跌幅，竞价开始后更新实际行情', async (t) => {
  const h = harness({ 'aShareTurnover.stocks.symbols': ['sz002475', 'sh000001'] });
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
  const { StockAlerts } = h.load('../dist/features/watchlist/alerts.js');
  let now = new Date('2026-12-24T09:12:00+08:00');
  const stocks = new WatchlistController(h.context, {
    now: () => now,
    provider: { load: async () => assert.fail('不应主动请求') }
  });
  const alerts = new StockAlerts(h.context, stocks, { now: () => now });
  t.after(() => {
    alerts.dispose();
    stocks.dispose();
  });
  const q = {
    symbol: 'sz002475',
    name: '立讯精密',
    price: 51.02,
    priceText: '51.02',
    delta: 0.42,
    previousClose: 50.6,
    percent: 0.83,
    high: 52,
    low: 49,
    date: '2026-12-23',
    timestamp: '20261223150000'
  };
  stocks.quotes.set(q.symbol, q);
  stocks.quotes.set('sh000001', { ...q, name: '上证指数', symbol: 'sh000001', timestamp: '20261223140200' });
  const { init, web } = await edit({ h, q }, alerts);
  assert.equal(init.context.quote.price, 51.02);
  assert.equal(init.context.quote.referenceOnly, true);
  assert.equal(init.context.quote.percent, null);
  assert.equal(init.context.quote.fresh, false);
  const other = await edit({ h, q }, alerts, 'sh000001');
  assert.equal(other.init.context.unit, '点');
  assert.equal(other.init.context.quote, null);
  now = new Date('2026-12-24T09:20:10+08:00');
  stocks.quotes.set(q.symbol, {
    ...q,
    price: 52,
    priceText: '52.00',
    date: '2026-12-24',
    timestamp: '20261224092010',
    percent: 1.92
  });
  await alerts.tick();
  assert.equal(web.messages.at(-1).context.quote.price, 52);
  assert.equal(web.messages.at(-1).context.quote.fresh, true);
  assert.equal(web.messages.at(-1).context.quote.referenceOnly, false);
});
test('不同股票同时保存互不覆盖，隐去页面不会接受额外修改，再显示时保留草稿', async (t) => {
  const s = setup(),
    c = new s.StockAlerts(s.h.context, s.stocks, { now: () => s.now });
  t.after(() => c.dispose());
  s.stocks.config.symbols.push('sz002475');
  const first = await edit(s, c),
    second = await edit(s, c, 'sz002475');
  await Promise.all([first.send('save', { rule: { rise: 5 } }), second.send('save', { rule: { lower: 40 } })]);
  assert.deepEqual(s.h.store.get('stockPriceAlertsV1'), { sh600105: { rise: 5 }, sz002475: { lower: 40 } });
  first.panel.setVisible(false);
  await first.send('save', { rule: { rise: 10 } });
  assert.equal(s.h.store.get('stockPriceAlertsV1').sh600105.rise, 5);
  first.panel.setVisible(true);
  assert.equal(first.web.messages.at(-1).type, 'context');
  assert.equal(first.web.messages.at(-1).rule, undefined);
});
