'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');

const HK1 = 'hk00700';
const HK2 = 'hk09988';
const HK3 = 'hk03690';
const US1 = 'usAAPL';
const US2 = 'usTSLA';

function quote(symbol, percent = 1, time = '2026-12-07 10:00:00') {
  const q = Array(40).fill('0');
  q[1] = symbol;
  q[2] = symbol.slice(2);
  q[3] = '102.00';
  q[4] = '100.00';
  q[30] = time;
  q[31] = '2.00';
  q[32] = String(percent);
  q[33] = '103.00';
  q[34] = '99.00';
  return `v_${symbol}="${q.join('~')}";`;
}

function setup(configuration = {}) {
  const h = harness(configuration);
  let now = new Date('2026-12-07T10:00:00+08:00');
  let requests = 0;
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
  const c = new WatchlistController(h.context, {
    now: () => now,
    provider: { load: async () => { requests++; return { quotes: new Map(), errors: new Map() }; } }
  });
  c.overseas.request = async () => { requests++; return ''; };
  c.overseas.extendedProvider = { load: async () => { requests++; return { quotes: new Map(), errors: new Map() }; } };
  return {
    ...h,
    c,
    requests: () => requests,
    setNow(value) { now = new Date(value); },
    setQuote(symbol, percent = 1, time) {
      const market = symbol.slice(0, 2);
      const { parseOverseasQuotes } = require('../dist/features/watchlist/overseas/controller.js');
      const result = parseOverseasQuotes(quote(symbol, percent, time), market, [symbol]);
      assert.equal(result.errors.size, 0);
      c.overseas.quotes.set(symbol, result.quotes.get(symbol));
    }
  };
}

test('港美状态栏默认关闭；独立固定显示，行情时间、缓存和交互与 A 股分离', () => {
  const h = setup({
    'aShareTurnover.stocks.hkSymbols': [HK1],
    'aShareTurnover.stocks.usSymbols': [US1]
  });
  try {
    h.c.publish();
    const { hk, us } = h.c.overseas.statusItems;
    assert.equal(hk.visible, undefined);
    assert.equal(us.visible, undefined);
    assert.equal(h.c.status.visible, true);
    h.setQuote(HK1);
    h.setQuote(US1, -1, '2026-12-04 16:00:00');
    h.values.set('aShareTurnover.stocks.hkStatusBarMode', 'fixed');
    h.values.set('aShareTurnover.stocks.usStatusBarMode', 'fixed');
    h.c.overseas.cached.add(HK1);
    h.c.overseas.renderStatusBars();
    assert.equal(hk.visible, true);
    assert.equal(us.visible, true);
    assert.match(hk.text, /港股.*hk00700.*102\.00.*未更新/);
    assert.match(hk.tooltip.value, /10:00:00（香港时间）/);
    assert.match(hk.tooltip.value, /缓存或未更新/);
    assert.match(us.text, /美股.*usAAPL.*常规.*夜盘暂无/);
    assert.match(us.tooltip.value, /美东时间/);
    assert.doesNotMatch(us.tooltip.value, /点击在浏览器查看行情/);
    assert.match(us.tooltip.value, /点击选择固定显示的美股/);
    assert.deepEqual(hk.command.arguments, ['hk']);
    assert.deepEqual(us.command.arguments, ['us']);
    assert.equal(h.c.config.selected, 'sh000001');
    assert.equal(h.requests(), 0);
  } finally {
    h.c.dispose();
  }
});

test('港美状态栏涨跌和平盘都不显示箭头，保留数字、颜色及行情说明', () => {
  const h = setup({
    'aShareTurnover.stocks.hkSymbols': [HK1],
    'aShareTurnover.stocks.hkStatusBarMode': 'fixed',
    'aShareTurnover.stocks.usSymbols': [US1],
    'aShareTurnover.stocks.usStatusBarMode': 'fixed'
  });
  try {
    h.setNow('2026-12-08T22:40:00+08:00'); // 美东盘中
    const { hk, us } = h.c.overseas.statusItems;
    for (const [percent, expected, color] of [
      [1.25, '+1.25%', 'charts.red'],
      [-1.25, '-1.25%', 'charts.green'],
      [0, '0.00%', undefined]
    ]) {
      h.setQuote(HK1, percent, '2026-12-08 22:40:00');
      h.setQuote(US1, percent, '2026-12-08 09:40:00');
      h.c.overseas.renderStatusBars();
      for (const status of [hk, us]) {
        assert.ok(status.text.includes(`102.00 (${expected})`));
        assert.doesNotMatch(status.text, /\$\((?:triangle-up|triangle-down|dash)\)/);
        assert.equal(status.color?.id, color);
        assert.match(status.tooltip.value, /行情时间/);
      }
      assert.match(us.text, /常规/);
    }
    assert.equal(h.requests(), 0);
  } finally {
    h.c.dispose();
  }
});

test('港美显示开关与轮播独立：隐藏保留模式，隐藏期间修改不会重新显示，也不产生请求', async () => {
  const h = setup({
    'aShareTurnover.stocks.hkSymbols': [HK1, HK2],
    'aShareTurnover.stocks.hkGroups': [{ id: 'focus', name: '关注', symbols: [HK1, HK2] }],
    'aShareTurnover.stocks.hkStatusBarMode': 'group',
    'aShareTurnover.stocks.hkStatusBarGroup': 'focus',
    'aShareTurnover.stocks.usSymbols': [US1, US2]
  });
  const { c } = h;
  const { hk, us } = c.overseas.statusItems;
  let redraws = 0;
  c.onDidChangeTreeData(() => redraws++);
  c.insights.decorate = () => { throw new Error('状态栏设置不得触发列表指标请求'); };
  try {
    c.overseas.renderStatusBars();
    assert.equal(hk.visible, true);
    assert.equal(us.visible, undefined);
    assert.equal(c.overseas.statusDisplayMode('hk'), 'group');
    assert.equal(c.overseas.statusDisplayMode('us'), 'fixed');

    await c.overseas.setStatusVisibility('hk', false);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'off');
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarLastMode'), 'group');
    assert.equal(c.overseas.statusDisplayMode('hk'), 'group');
    assert.equal(hk.visible, false);
    await c.overseas.setStatusVisibility('hk', true);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'group');
    assert.match(hk.tooltip.value, /关注/);
    assert.equal(hk.visible, true);

    await c.overseas.setStatusVisibility('hk', false);
    await c.overseas.setStatusDisplayMode('hk', 'all');
    assert.equal(hk.visible, false);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'off');
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarLastMode'), 'all');
    assert.equal(c.overseas.statusDisplayMode('hk'), 'all');
    await c.overseas.setStatusVisibility('hk', true);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'all');
    assert.match(hk.tooltip.value, /全部港股自选/);

    // 独立市场互不干扰；首次显示默认固定，显示时修改轮播立即生效。
    await c.overseas.setStatusVisibility('us', true);
    assert.equal(h.values.get('aShareTurnover.stocks.usStatusBarMode'), 'fixed');
    assert.equal(us.visible, true);
    await c.overseas.setStatusDisplayMode('us', 'all');
    assert.equal(h.values.get('aShareTurnover.stocks.usStatusBarMode'), 'all');
    assert.equal(h.values.get('aShareTurnover.stocks.usStatusBarLastMode'), 'all');
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'all');

    // 连续操作以调用顺序串行执行，读取的是前一次保存的结果。
    await Promise.all([
      c.overseas.setStatusVisibility('hk', false),
      c.overseas.setStatusDisplayMode('hk', 'group'),
      c.overseas.setStatusVisibility('hk', true)
    ]);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'group');
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarLastMode'), 'group');
    assert.match(hk.tooltip.value, /关注/);
    assert.equal(redraws, 0);
    assert.equal(h.requests(), 0);
  } finally {
    c.dispose();
  }
});

test('旧配置、无效保存模式、本机回退、图钉与老板键保持状态栏选择一致', async () => {
  const h = setup({
    'aShareTurnover.stocks.hkSymbols': [HK1, HK2],
    'aShareTurnover.stocks.hkStatusBarMode': 'all',
    'aShareTurnover.stocks.usSymbols': [US1],
    'aShareTurnover.stocks.usStatusBarMode': 'off',
    'aShareTurnover.stocks.usStatusBarLastMode': 'invalid'
  });
  const { c } = h;
  const { hk, us } = c.overseas.statusItems;
  const getConfiguration = h.api.workspace.getConfiguration;
  try {
    c.overseas.renderStatusBars();
    assert.equal(c.overseas.statusDisplayMode('hk'), 'all');
    assert.equal(c.overseas.statusDisplayMode('us'), 'fixed');
    await c.overseas.setStatusVisibility('us', true);
    assert.equal(h.values.get('aShareTurnover.stocks.usStatusBarMode'), 'fixed');
    assert.equal(us.visible, true);

    // settings.json 暂时不可写时，隐藏和重新显示仍能从本机回退读取模式。
    h.api.workspace.getConfiguration = (section) => {
      const config = getConfiguration(section);
      return {
        ...config,
        update: async (key, ...args) => {
          if (section === 'aShareTurnover' && key.startsWith('stocks.hkStatusBar')) throw new Error('只读设置');
          return config.update(key, ...args);
        }
      };
    };
    await c.overseas.setStatusVisibility('hk', false);
    assert.equal(hk.visible, false);
    assert.equal(c.overseas.statusDisplayMode('hk'), 'all');
    await c.overseas.setStatusDisplayMode('hk', 'group');
    assert.equal(c.overseas.statusDisplayMode('hk'), 'group');
    await c.overseas.setStatusVisibility('hk', true);
    assert.equal(hk.visible, true);
    assert.equal(h.store.get('stockSettingsFallback')['stocks.hkStatusBarMode'], 'group');
    assert.equal(h.store.get('stockSettingsFallback')['stocks.hkStatusBarLastMode'], 'group');

    // 老板键启用后，设置操作不能改变已保存状态。
    c.hidden = true;
    c.overseas.renderStatusBars();
    await c.overseas.setStatusVisibility('hk', false);
    await c.overseas.setStatusDisplayMode('hk', 'all');
    assert.equal(h.store.get('stockSettingsFallback')['stocks.hkStatusBarMode'], 'group');
    assert.equal(h.store.get('stockSettingsFallback')['stocks.hkStatusBarLastMode'], 'group');
    c.hidden = false;
    c.overseas.renderStatusBars();
    assert.equal(hk.visible, true);

    await c.overseas.setStatusVisibility('hk', false);
    await c.overseas.selectStatus(c.overseas.element(HK2));
    assert.equal(hk.visible, true);
    assert.equal(h.store.get('stockSettingsFallback')['stocks.hkStatusBarMode'], 'fixed');
    assert.equal(h.store.get('stockSettingsFallback')['stocks.hkStatusBarLastMode'], 'fixed');
    assert.equal(h.store.get('stockSettingsFallback')['stocks.hkStatusBarSymbol'], HK2);
    await assert.rejects(c.overseas.setStatusDisplayMode('hk', 'off'), /无效/);
    assert.equal(h.requests(), 0);
  } finally {
    h.api.workspace.getConfiguration = getConfiguration;
    c.dispose();
  }
});

test('港美各自按间隔轮播分组和全部自选；排序、轮播与设置不会触发请求', async () => {
  const h = setup({
    'aShareTurnover.stocks.hkSymbols': [HK1, HK2, HK3],
    'aShareTurnover.stocks.hkGroups': [
      { id: 'growth', name: '成长', symbols: [HK1, HK2] }
    ],
    'aShareTurnover.stocks.usSymbols': [US1, US2],
    'aShareTurnover.stocks.hkStatusBarMode': 'group',
    'aShareTurnover.stocks.hkStatusBarGroup': 'growth',
    'aShareTurnover.stocks.hkStatusBarIntervalSeconds': 1,
    'aShareTurnover.stocks.usStatusBarMode': 'all',
    'aShareTurnover.stocks.usStatusBarIntervalSeconds': 2
  });
  try {
    const { hk, us } = h.c.overseas.statusItems;
    h.c.insights.decorate = () => { throw new Error('状态栏不得查询列表指标'); };
    h.c.overseas.renderStatusBars();
    assert.match(hk.text, /hk00700/);
    assert.match(us.text, /usAAPL/);
    h.setNow('2026-12-07T10:00:01+08:00');
    h.c.overseas.tick(false);
    assert.match(hk.text, /hk09988/);
    assert.match(us.text, /usAAPL/);
    h.setNow('2026-12-07T10:00:02+08:00');
    h.c.overseas.tick(false);
    assert.match(hk.text, /hk00700/);
    assert.match(us.text, /usTSLA/);
    assert.match(hk.tooltip.value, /成长，每 1 秒切换/);
    assert.match(us.tooltip.value, /全部美股自选，每 2 秒切换/);
    await h.c.updateSetting('stocks.hkStatusBarGroup', 'ungrouped');
    assert.match(hk.text, /hk03690/);
    await h.c.updateSetting('stocks.hkStatusBarMode', 'all');
    assert.match(hk.text, /hk00700/);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarSymbol'), undefined);
    assert.equal(h.requests(), 0);
  } finally {
    h.c.dispose();
  }
});

test('轮播跟随侧栏组内排序，报价未变化时不重复写入状态栏', () => {
  const h = setup({
    'aShareTurnover.stocks.hkSymbols': [HK1, HK2, HK3],
    'aShareTurnover.stocks.hkGroups': [{ id: 'g', name: '观察', symbols: [HK1, HK2] }],
    'aShareTurnover.stocks.sortBy': 'percentDesc',
    'aShareTurnover.stocks.hkStatusBarMode': 'all',
    'aShareTurnover.stocks.hkStatusBarIntervalSeconds': 1
  });
  try {
    h.setQuote(HK1, 1);
    h.setQuote(HK2, 5);
    h.setQuote(HK3, 8);
    h.c.overseas.renderStatusBars();
    const hk = h.c.overseas.statusItems.hk;
    assert.match(hk.text, /hk09988/);
    const writes = { ...hk.writes };
    h.c.overseas.renderStatusBars();
    assert.deepEqual(hk.writes, writes);
    h.setNow('2026-12-07T10:00:01+08:00');
    h.c.overseas.tick(false);
    assert.match(hk.text, /hk00700/);
    h.setNow('2026-12-07T10:00:02+08:00');
    h.c.overseas.tick(false);
    assert.match(hk.text, /hk03690/);
    assert.equal(h.requests(), 0);
  } finally {
    h.c.dispose();
  }
});

test('空分组、删除分组及移除固定个股时清晰回退；无自选时仍可辨认', async () => {
  const h = setup({
    'aShareTurnover.stocks.hkSymbols': [HK1, HK2],
    'aShareTurnover.stocks.hkGroups': [{ id: 'g', name: '空组', symbols: [] }],
    'aShareTurnover.stocks.hkStatusBarMode': 'group',
    'aShareTurnover.stocks.hkStatusBarGroup': 'g',
    'aShareTurnover.stocks.hkStatusBarSymbol': HK2
  });
  try {
    h.c.overseas.renderStatusBars();
    const hk = h.c.overseas.statusItems.hk;
    assert.match(hk.text, /hk09988/);
    assert.match(hk.tooltip.value, /空组.*暂无港股自选.*固定选择/);
    await h.c.writeSettings([['stocks.hkGroups', []]], false);
    assert.match(hk.tooltip.value, /所选分组已删除或不存在.*固定选择/);
    // 避免自选成员变更本身造成刷新，聚焦状态栏回退。
    h.c.paused = true;
    await h.c.overseas.mutate('hk', (list) => list.filter((s) => s !== HK2));
    assert.match(hk.text, /hk00700/);
    await h.c.overseas.mutate('hk', () => []);
    assert.match(hk.text, /港股.*暂无自选/);
    assert.match(hk.tooltip.value, /请先在自选列表中添加/);
    assert.equal(h.requests(), 0);
  } finally {
    h.c.dispose();
  }
});

test('点击状态栏与自选图钉选择固定个股，取消、删除和隐藏期间不会保存或额外请求', async () => {
  const h = setup({
    'aShareTurnover.stocks.hkSymbols': [HK1, HK2],
    'aShareTurnover.stocks.hkStatusBarMode': 'all'
  });
  try {
    const hk = h.c.overseas.statusItems.hk;
    h.c.overseas.renderStatusBars();
    let entries;
    h.api.window.showQuickPick = async (items) => {
      entries = items;
      return items.find((item) => item.symbol === HK2);
    };
    await h.c.overseas.selectStatus('hk');
    assert.match(entries.find((item) => item.symbol === HK1).description, /当前显示/);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarSymbol'), HK2);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'fixed');
    assert.match(hk.text, /hk09988/);
    await h.c.writeSettings([['stocks.hkStatusBarMode', 'off']], false);
    assert.equal(hk.visible, false);
    await h.c.overseas.selectStatus(h.c.overseas.element(HK1));
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'fixed');
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarSymbol'), HK1);
    h.api.window.showQuickPick = async () => undefined;
    await h.c.overseas.selectStatus('hk');
    await h.c.overseas.selectStatus({ market: 'hk', symbol: 'hk09999' });
    h.c.hidden = true;
    await h.c.overseas.selectStatus(h.c.overseas.element(HK2));
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarSymbol'), HK1);
    h.c.hidden = false;
    let finish;
    h.api.window.showQuickPick = async (items) => new Promise((resolve) => {
      finish = () => resolve(items.find((item) => item.symbol === HK2));
    });
    const pending = h.c.overseas.selectStatus('hk');
    h.c.hidden = true;
    finish();
    await pending;
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarSymbol'), HK1);
    assert.equal(h.requests(), 0);
  } finally {
    h.c.dispose();
  }
});

test('暂停、老板键、时间回拨及释放不会造成额外轮询', () => {
  const h = setup({
    'aShareTurnover.stocks.hkSymbols': [HK1, HK2],
    'aShareTurnover.stocks.hkStatusBarMode': 'all',
    'aShareTurnover.stocks.hkStatusBarIntervalSeconds': 5
  });
  const { hk, us } = h.c.overseas.statusItems;
  let disposed = 0;
  hk.dispose = () => { disposed++; };
  us.dispose = () => { disposed++; };
  try {
    h.setQuote(HK1);
    h.setQuote(HK2);
    h.c.paused = true;
    h.c.overseas.renderStatusBars();
    assert.match(hk.text, /暂停/);
    assert.equal(hk.color, undefined);
    h.setNow('2026-12-07T10:00:05+08:00');
    h.c.overseas.tick(false);
    assert.match(hk.text, /hk09988/);
    h.setNow('2026-12-07T09:59:50+08:00');
    h.c.overseas.tick(false);
    h.setNow('2026-12-07T09:59:54+08:00');
    h.c.overseas.tick(false);
    assert.match(hk.text, /hk09988/);
    h.setNow('2026-12-07T09:59:55+08:00');
    h.c.overseas.tick(false);
    assert.match(hk.text, /hk00700/);
    h.c.setHidden(true);
    assert.equal(hk.visible, false);
    h.setNow('2026-12-07T10:00:20+08:00');
    h.c.setHidden(false);
    assert.match(hk.text, /hk00700/);
    h.setNow('2026-12-07T10:00:24+08:00');
    h.c.overseas.tick(false);
    assert.match(hk.text, /hk00700/);
    h.setNow('2026-12-07T10:00:25+08:00');
    h.c.overseas.tick(false);
    assert.match(hk.text, /hk09988/);
    assert.equal(h.requests(), 0);
  } finally {
    h.c.dispose();
  }
  assert.equal(disposed, 2);
});

test('美股夜盘行情沿用既有报价、交易日与时效提示，切换时段不发请求', async () => {
  const h = setup({
    'aShareTurnover.stocks.usSymbols': [US1],
    'aShareTurnover.stocks.usStatusBarMode': 'fixed'
  });
  const { UsExtendedProvider } = require('../dist/features/watchlist/overseas/extended-session.js');
  const fields = Array(36).fill('0');
  fields[0] = '苹果';
  fields[1] = '100';
  fields[3] = '2026-12-07 10:05:00';
  fields[21] = '102';
  fields[22] = '2';
  fields[23] = '2';
  fields[24] = 'Dec 06 09:05PM EST';
  fields[25] = 'Dec 04 04:00PM EST';
  fields[29] = '2026';
  fields[35] = '100';
  h.setNow('2026-12-07T10:05:00+08:00');
  h.setQuote(US1, 2, '2026-12-04 16:00:00');
  const provider = new UsExtendedProvider(async () => `var hq_str_gb_aapl="${fields.join(',')}";`);
  try {
    const result = await provider.load([US1], new AbortController().signal, new Date('2026-12-07T02:05:00Z'));
    const night = result.quotes.get(US1);
    assert.ok(night);
    h.c.overseas.extended.set(US1, { overnight: night });
    h.c.overseas.renderStatusBars();
    const us = h.c.overseas.statusItems.us;
    assert.match(us.text, /苹果.*102.*夜盘/);
    assert.match(us.tooltip.value, /所属交易日：2026-12-07/);
    h.c.overseas.extendedCached.add(US1 + ':overnight');
    h.c.overseas.renderStatusBars();
    assert.match(us.text, /夜盘.*缓存/);
    assert.equal(us.color, undefined);
    await h.c.overseas.setUsDisplayMode('pre');
    assert.match(us.text, /暂无盘前行情/);
    assert.equal(h.requests(), 0);
  } finally {
    h.c.dispose();
  }
});

test('美股状态栏自动模式准确标记休市，夜盘待确认时不冒称休市', async () => {
  const h = setup({
    'aShareTurnover.stocks.usSymbols': [US1],
    'aShareTurnover.stocks.usStatusBarMode': 'fixed'
  });
  try {
    h.setNow('2026-12-05T02:00:00Z'); // 周五美东 21:00，进入周末休市。
    h.setQuote(US1, 2, '2026-12-04 16:00:00');
    h.c.overseas.renderStatusBars();
    const us = h.c.overseas.statusItems.us;
    assert.equal(h.c.overseas.displayInfo(US1).description, '常规');
    assert.match(us.text, /常规.*休市/);
    assert.match(us.tooltip.value, /自动：休市/);
    assert.equal(h.c.getTreeItem(h.c.overseas.element(US1)).description, '常规');

    // 尚无任何报价时仍可辨认当前处于休市状态。
    h.c.overseas.quotes.delete(US1);
    h.c.overseas.renderStatusBars();
    assert.match(us.text, /暂无常规行情.*休市/);
    h.setQuote(US1, 2, '2026-12-04 16:00:00');

    // 已有盘后报价自带休市提示，避免在状态栏重复显示。
    const { parseExtended } = require('../dist/features/watchlist/overseas/extended-session.js');
    const fields = Array(36).fill('0');
    fields[0] = '苹果';
    fields[1] = '100';
    fields[3] = '2026-12-05 08:30:00';
    fields[21] = '102';
    fields[22] = '2';
    fields[23] = '2';
    fields[24] = 'Dec 04 07:30PM EST';
    fields[25] = 'Dec 04 04:00PM EST';
    fields[29] = '2026';
    fields[35] = '100';
    const post = parseExtended(
      `var hq_str_gb_aapl="${fields.join(',')}";`,
      [US1],
      new Date('2026-12-05T00:30:00Z')
    ).quotes.get(US1);
    assert.ok(post);
    h.c.overseas.extended.set(US1, { post });
    h.c.overseas.renderStatusBars();
    assert.match(us.text, /盘后.*休市/);
    assert.equal((us.text.match(/休市/g) || []).length, 1);

    // 跨入未覆盖年份，插件不能假定夜盘休市。
    h.setNow('2029-01-01T02:00:00Z');
    h.c.overseas.renderStatusBars();
    assert.match(us.text, /夜盘待确认/);
    assert.doesNotMatch(us.text, /休市/);
    assert.match(h.c.getTreeItem(h.c.overseas.element(US1)).description, /夜盘待确认/);

    // 用户手动查看历史盘中时，不改变已有列表时段语义。
    await h.c.overseas.setUsDisplayMode('regular');
    assert.match(us.text, /盘中.*历史/);
    assert.doesNotMatch(us.text, /休市/);
    assert.equal(h.requests(), 0);
  } finally {
    h.c.dispose();
  }
});
