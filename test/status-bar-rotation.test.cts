'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');
const { parseQuotes } = require('../dist/features/watchlist/quotes.js');

const INDEX = 'sh000001';
const A = 'sh600000';
const B = 'sz' + '000001';
const C = 'sz' + '300750';
const D = 'sh601318';

function quote(symbol, percent = 1) {
  const values = Array(40).fill('0');
  values[1] = symbol;
  values[2] = symbol.slice(2);
  values[3] = '11.30';
  values[4] = '11.20';
  values[30] = '20261026150000';
  values[31] = '0.10';
  values[32] = String(percent);
  values[33] = '11.40';
  values[34] = '11.00';
  return parseQuotes(`v_${symbol}="${values.join('~')}";`, [symbol]).quotes.get(symbol);
}

function setup(extra = {}) {
  const h = harness(extra);
  let now = new Date('2026-10-26T15:30:00+08:00');
  const calls = [];
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
  const c = new WatchlistController(h.context, {
    now: () => now,
    provider: {
      load: async (symbols) => {
        calls.push([...symbols]);
        return {
          quotes: new Map(symbols.map((symbol) => [symbol, quote(symbol)])),
          errors: new Map()
        };
      }
    }
  });
  return {
    ...h,
    c,
    calls,
    setNow: (value) => {
      now = new Date(value);
    }
  };
}

test('默认固定显示；全部自选按侧栏分组和组内排序轮播，设置与切换无需请求', async () => {
  const h = setup({
    'aShareTurnover.stocks.symbols': [A, B, C, D],
    'aShareTurnover.stocks.groups': [
      { id: 'g-one', name: '观察', symbols: [A, C] },
      { id: 'g-two', name: '持仓', symbols: [B] }
    ],
    'aShareTurnover.stocks.sortBy': 'percentDesc'
  });
  try {
    for (const [symbol, percent] of [[A, 1], [B, 2], [C, 5], [D, -1], [INDEX, 0]]) {
      h.c.quotes.set(symbol, quote(symbol, percent));
    }
    h.c.publish();
    assert.equal(h.c.displayedStatusSymbol(), INDEX);
    assert.match(h.c.status.text, /sh000001/);
    await h.c.updateSetting('stocks.statusBarRotationGroup', 'g-one');
    await h.c.updateSetting('stocks.statusBarRotationIntervalSeconds', 5);
    await h.c.updateSetting('stocks.statusBarRotation', 'all');
    assert.equal(h.c.displayedStatusSymbol(), C);
    assert.match(h.c.status.tooltip.value, /全部 A 股自选.*5 秒/);
    assert.equal(h.c.config.selected, INDEX);
    for (const [time, expected] of [
      ['2026-10-26T15:30:05+08:00', A],
      ['2026-10-26T15:30:10+08:00', B],
      ['2026-10-26T15:30:15+08:00', D],
      ['2026-10-26T15:30:20+08:00', C]
    ]) {
      h.setNow(time);
      await h.c.tick();
      assert.equal(h.c.displayedStatusSymbol(), expected);
      assert.match(h.c.status.text, new RegExp(expected));
    }
    assert.equal(h.c.config.selected, INDEX);
    await h.c.updateSetting('stocks.statusBarRotation', 'off');
    assert.equal(h.c.displayedStatusSymbol(), INDEX);
    assert.equal(h.calls.length, 0);
  } finally {
    h.c.dispose();
  }
});

test('指定分组、未分组及空组和删除时的固定选择回退，分组修改即时生效', async () => {
  const h = setup({
    'aShareTurnover.stocks.symbols': [A, B, C],
    'aShareTurnover.stocks.statusBarSymbol': B,
    'aShareTurnover.stocks.groups': [{ id: 'g-one', name: '观察', symbols: [A, C] }],
    'aShareTurnover.stocks.statusBarRotation': 'group',
    'aShareTurnover.stocks.statusBarRotationGroup': 'g-one'
  });
  try {
    h.c.publish();
    assert.equal(h.c.displayedStatusSymbol(), A);
    await h.c.grouping.rename('g-one', '长线');
    assert.match(h.c.status.tooltip.value, /底部轮播：长线/);
    await h.c.grouping.remove('g-one');
    assert.equal(h.c.displayedStatusSymbol(), B);
    assert.match(h.c.status.tooltip.value, /所选分组已删除或不存在.*固定选择/);
    await h.c.updateSetting('stocks.groups', [{ id: 'g-one', name: '空组', symbols: [] }]);
    assert.equal(h.c.displayedStatusSymbol(), B);
    assert.match(h.c.status.tooltip.value, /空组.*暂无 A 股自选/);
    await h.c.updateSetting('stocks.groups', [{ id: 'g-one', name: '空组', symbols: [A] }]);
    assert.equal(h.c.displayedStatusSymbol(), A);
    await h.c.remove(A);
    assert.equal(h.c.displayedStatusSymbol(), B);
    assert.match(h.c.status.tooltip.value, /暂无 A 股自选/);
    await h.c.updateSetting('stocks.statusBarRotationGroup', 'ungrouped');
    assert.equal(h.c.displayedStatusSymbol(), B);
    h.setNow('2026-10-26T15:30:05+08:00');
    await h.c.tick();
    assert.equal(h.c.displayedStatusSymbol(), C);
    assert.equal(h.calls.length, 0);
  } finally {
    h.c.dispose();
  }
});

test('手动选择范围内外的代码立即可见一个间隔，关闭轮播恢复所选固定代码', async () => {
  const h = setup({
    'aShareTurnover.stocks.symbols': [A, B, C],
    'aShareTurnover.stocks.groups': [{ id: 'g-one', name: '观察', symbols: [A, C] }],
    'aShareTurnover.stocks.statusBarRotation': 'group',
    'aShareTurnover.stocks.statusBarRotationGroup': 'g-one'
  });
  try {
    h.c.publish();
    h.setNow('2026-10-26T15:30:02+08:00');
    await h.c.selectStatus(INDEX);
    assert.equal(h.c.displayedStatusSymbol(), INDEX);
    h.setNow('2026-10-26T15:30:06+08:00');
    await h.c.tick();
    assert.equal(h.c.displayedStatusSymbol(), INDEX);
    h.setNow('2026-10-26T15:30:07+08:00');
    await h.c.tick();
    assert.equal(h.c.displayedStatusSymbol(), A);

    h.setNow('2026-10-26T15:30:08+08:00');
    await h.c.selectStatus(B);
    assert.equal(h.c.displayedStatusSymbol(), B);
    h.setNow('2026-10-26T15:30:12+08:00');
    await h.c.tick();
    assert.equal(h.c.displayedStatusSymbol(), B);
    h.setNow('2026-10-26T15:30:13+08:00');
    await h.c.tick();
    assert.equal(h.c.displayedStatusSymbol(), A);
    let entries;
    h.api.window.showQuickPick = async (items) => {
      entries = items;
      return undefined;
    };
    await h.c.selectStatus();
    assert.match(entries.find((entry) => entry.symbol === A).description, /当前显示/);
    assert.doesNotMatch(entries.find((entry) => entry.symbol === B).description, /当前显示/);

    await h.c.selectStatus(C);
    assert.equal(h.c.displayedStatusSymbol(), C);
    h.setNow('2026-10-26T15:30:18+08:00');
    await h.c.tick();
    assert.equal(h.c.displayedStatusSymbol(), A);
    await h.c.updateSetting('stocks.statusBarRotation', 'off');
    assert.equal(h.c.displayedStatusSymbol(), C);
    assert.equal(h.c.config.selected, C);
    assert.equal(h.calls.length, 0);
  } finally {
    h.c.dispose();
  }
});

test('暂停、隐藏、旧总开关和系统时间回拨时轮播保持可控', async () => {
  const h = setup({
    'aShareTurnover.stocks.symbols': [A, B],
    'aShareTurnover.stocks.statusBarRotation': 'all'
  });
  try {
    h.c.quotes.set(A, quote(A));
    h.c.quotes.set(B, quote(B));
    h.c.publish();
    h.c.paused = true;
    h.setNow('2026-10-26T15:30:05+08:00');
    await h.c.tick();
    assert.equal(h.c.displayedStatusSymbol(), B);
    assert.match(h.c.status.text, /暂停/);
    h.setNow('2026-10-26T15:29:50+08:00');
    await h.c.tick();
    h.setNow('2026-10-26T15:29:54+08:00');
    await h.c.tick();
    assert.equal(h.c.displayedStatusSymbol(), B);
    h.setNow('2026-10-26T15:29:55+08:00');
    await h.c.tick();
    assert.equal(h.c.displayedStatusSymbol(), A);

    h.c.setHidden(true);
    h.setNow('2026-10-26T15:30:10+08:00');
    await h.c.tick();
    assert.equal(h.c.status.visible, false);
    h.c.setHidden(false);
    assert.equal(h.c.displayedStatusSymbol(), A);
    h.setNow('2026-10-26T15:30:14+08:00');
    await h.c.tick();
    assert.equal(h.c.displayedStatusSymbol(), A);
    h.setNow('2026-10-26T15:30:15+08:00');
    await h.c.tick();
    assert.equal(h.c.displayedStatusSymbol(), B);

    await h.api.workspace.getConfiguration('aShareTurnover').update('stocks.enabled', false);
    h.setNow('2026-10-26T15:30:30+08:00');
    await h.c.tick();
    assert.equal(h.c.status.visible, true);
    assert.equal(h.c.displayedStatusSymbol(), A);
    await h.api.workspace.getConfiguration('aShareTurnover').update('stocks.enabled', true);
    assert.equal(h.c.displayedStatusSymbol(), A);
    h.setNow('2026-10-26T15:30:34+08:00');
    await h.c.tick();
    assert.equal(h.c.displayedStatusSymbol(), A);
    h.setNow('2026-10-26T15:30:35+08:00');
    await h.c.tick();
    assert.equal(h.c.displayedStatusSymbol(), B);
    assert.equal(h.calls.length, 0);
  } finally {
    h.c.dispose();
  }
});

test('集合竞价与开盘仍按原时间请求，轮播及盘外轮播不增加行情请求', async () => {
  const h = setup({
    'aShareTurnover.stocks.symbols': [A, B],
    'aShareTurnover.stocks.statusBarRotation': 'all',
    'aShareTurnover.stocks.statusBarRotationIntervalSeconds': 1
  });
  try {
    h.setNow('2026-10-26T09:15:00+08:00');
    h.c.publish();
    await h.c.tick();
    assert.deepEqual(h.calls, [[A, B]]);
    const first = h.c.displayedStatusSymbol();
    h.setNow('2026-10-26T09:15:01+08:00');
    await h.c.tick();
    assert.notEqual(h.c.displayedStatusSymbol(), first);
    await h.c.updateSetting('stocks.statusBarRotationIntervalSeconds', 2);
    await h.c.updateSetting('stocks.statusBarRotationGroup', 'ungrouped');
    await h.c.updateSetting('stocks.statusBarRotation', 'group');
    assert.equal(h.calls.length, 1);
    h.setNow('2026-10-26T09:25:00+08:00');
    await h.c.tick();
    assert.deepEqual(h.calls[1], [INDEX, A, B]);
    h.setNow('2026-10-26T15:30:00+08:00');
    await h.c.tick();
    h.setNow('2026-10-27T09:14:59+08:00');
    await h.c.tick();
    h.setNow('2026-10-31T09:15:00+08:00');
    await h.c.tick();
    assert.equal(h.calls.length, 2);
  } finally {
    h.c.dispose();
  }
});
