'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');
const { SYMBOLS, minutePayload, historyPayload } = require('./fixtures.cts');
const { buildSnapshot, parseMinute, parseHistory, session } = require('../dist/features/turnover/market.js');
const { view } = require('../dist/features/turnover/view.js');

const NOW = new Date('2026-10-26T10:30:30+08:00');
const clock = session(NOW);
const custom = { mode: 'custom', up: '#ff8800', down: '#3388ff' };
const theme = { mode: 'neutral', up: '#ff8800', down: '#3388ff' };
const defaults = { mode: 'redUpGreenDown', up: '#f14c4c', down: '#55b873' };

function snapshot(percent) {
  const value = buildSnapshot(
    SYMBOLS.map((s) => parseMinute(minutePayload(s), s)),
    SYMBOLS.map((s) => parseHistory(historyPayload(s), s)),
    NOW
  );
  const comparison = {
    previous: 200e8,
    current: 200e8 * (1 + percent / 100),
    delta: (200e8 * percent) / 100,
    percent
  };
  value.sameTime = comparison;
  value.previousDay = comparison;
  return value;
}

const base = {
  enabled: true,
  comparisonMode: 'sameTime',
  colorMode: 'neutral',
  turnoverAlerts: { enabled: false, percent: 20, colorize: true }
};

test('阈值变色跟随自选配色，保留严格阈值与独立提醒开关', () => {
  for (const [percent, expected] of [
    [20, undefined],
    [-20, undefined],
    [20.01, custom.up],
    [-20.01, custom.down]
  ]) {
    const result = view(snapshot(percent), {}, { ...base, stockColors: custom }, clock, NOW);
    assert.equal(result.color, expected);
    if (Math.abs(percent) > 20) {
      assert.match(result.markdown, /颜色遵循自选配色/);
      assert.doesNotMatch(result.markdown, /放量红色，缩量绿色/);
    }
  }
  assert.equal(view(snapshot(21), {}, { ...base, stockColors: defaults }, clock, NOW).color, 'charts.red');
  assert.equal(view(snapshot(-21), {}, { ...base, stockColors: defaults }, clock, NOW).color, 'charts.green');
  assert.equal(view(snapshot(21), {}, { ...base, stockColors: theme }, clock, NOW).color, undefined);
  assert.equal(
    view(
      snapshot(21),
      {},
      { ...base, stockColors: custom, turnoverAlerts: { ...base.turnoverAlerts, colorize: false } },
      clock,
      NOW
    ).color,
    undefined
  );
});

test('常规变色也使用自选色；平量、无效行情和暂停保持默认色', () => {
  const config = { ...base, colorMode: 'redUpGreenDown', stockColors: custom };
  assert.equal(view(snapshot(10), {}, config, clock, NOW).color, custom.up);
  assert.equal(view(snapshot(-10), {}, config, clock, NOW).color, custom.down);
  assert.equal(view(snapshot(0), {}, config, clock, NOW).color, undefined);
  assert.equal(view(snapshot(10), {}, { ...config, stockColors: theme }, clock, NOW).color, undefined);
  assert.equal(view(snapshot(-10), {}, { ...config, stockColors: defaults }, clock, NOW).color, 'charts.green');
  assert.equal(view(snapshot(10), { paused: true }, config, clock, NOW).color, undefined);
  assert.equal(view(snapshot(10), { cached: true }, config, clock, NOW).color, undefined);
  assert.equal(view(snapshot(10), { error: '请求失败' }, config, clock, NOW).color, undefined);
  const earlier = { ...clock, date: '2026-10-27' };
  assert.equal(view(snapshot(10), {}, config, earlier, NOW).color, undefined);
  const previous = snapshot(10);
  previous.previousDay = { previous: 200e8, current: 180e8, delta: -20e8, percent: -10 };
  assert.equal(view(previous, {}, { ...config, comparisonMode: 'previousDay' }, clock, NOW).color, custom.down);
});

test('状态栏设置切换和本机回退更新配色，HEX 与主题色正确赋值，不增加请求', async () => {
  const h = harness({
    'aShareTurnover.colorMode': 'redUpGreenDown',
    'aShareTurnover.stocks.colorMode': 'redUpGreenDown'
  });
  const { TurnoverController } = h.load('../dist/features/turnover/controller.js');
  const { StockSettings } = require('../dist/features/watchlist/settings.js');
  let currentTime = NOW;
  let requests = 0;
  const c = new TurnoverController(
    h.context,
    {
      load: async () => {
        requests++;
        return snapshot(10);
      }
    },
    () => currentTime
  );
  try {
    c.snapshot = snapshot(10);
    c.lastAttempt = currentTime.getTime();
    c.render();
    assert.equal(c.item.color.id, 'charts.red');
    const config = () => h.api.workspace.getConfiguration('aShareTurnover');
    await config().update('stocks.upColor', '#FF8800');
    await config().update('stocks.downColor', '#3388FF');
    await config().update('stocks.colorMode', 'custom');
    assert.equal(c.item.color, '#ff8800');
    c.snapshot = snapshot(-10);
    c.render();
    assert.equal(c.item.color, '#3388ff');
    await config().update('stocks.colorMode', 'neutral');
    assert.equal(c.item.color, undefined);
    await config().update('stocks.colorMode', 'redUpGreenDown');
    assert.equal(c.item.color.id, 'charts.green');

    const getConfiguration = h.api.workspace.getConfiguration;
    h.api.workspace.getConfiguration = (section) => ({
      ...getConfiguration(section),
      update: async () => {
        throw new Error('设置文件不可写');
      }
    });
    const stockSettings = new StockSettings(h.context);
    await stockSettings.set('stocks.colorMode', 'custom');
    await stockSettings.set('stocks.downColor', '#123456');
    currentTime = new Date('2026-10-26T10:30:31+08:00');
    await c.tick();
    assert.equal(c.item.color, '#123456');

    // 后续写入恢复时，配置事件先于回退缓存清理；下一次本地渲染也应读到新值。
    h.api.workspace.getConfiguration = getConfiguration;
    await stockSettings.set('stocks.downColor', '#abcdef');
    currentTime = new Date('2026-10-26T10:30:32+08:00');
    await c.tick();
    assert.equal(c.item.color, '#abcdef');
    assert.equal(requests, 0);
  } finally {
    c.dispose();
  }
});
