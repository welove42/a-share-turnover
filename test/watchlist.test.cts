'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');
const { parseQuotes } = require('../dist/features/watchlist/quotes.js');
const NOW = new Date('2026-10-26T10:30:30+08:00');
function quote(symbol, name = '测试股', price = '11.30', percent = '0.89', timestamp = '20261026103030') {
  const q = Array(40).fill('0');
  q[1] = name;
  q[2] = symbol.slice(2);
  q[3] = price;
  q[4] = '11.20';
  q[30] = timestamp;
  q[31] = '0.10';
  q[32] = percent;
  q[33] = '11.40';
  q[34] = '11.00';
  return parseQuotes(`v_${symbol}="${q.join('~')}";`, [symbol]).quotes.get(symbol);
}
function setup(extra = {}, load, cached = []) {
  const h = harness(extra);
  h.store.set('stockQuotes', cached);
  let now = NOW,
    calls = 0;
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
  const c = new WatchlistController(h.context, {
    now: () => now,
    provider: {
      load: async (...args) => {
        calls++;
        return load
          ? load(...args)
          : {
              quotes: new Map(args[0].map((s) => [s, quote(s, s === 'sh000001' ? '上证指数' : '测试股')])),
              errors: new Map()
            };
      }
    }
  });
  return {
    ...h,
    c,
    setNow: (d) => {
      now = new Date(d);
    },
    calls: () => calls
  };
}
function dragController(h) {
  return h.trees.get('welove42.aShareTurnover.marketWatch').dragAndDropController;
}

test('交易日9点重置旧报价显示，今日竞价恢复；休市不清空缓存', () => {
  const h = setup({
    'aShareTurnover.stocks.symbols': ['sh600519'],
    'aShareTurnover.stocks.statusBarSymbol': 'sh600519'
  });
  try {
    const old = quote('sh600519', '贵州茅台', '11.30', '8.9', '20261026150000');
    h.c.quotes.set('sh600519', old);
    h.c.paused = true;
    const item = () => h.c.getTreeItem(h.c.element('sh600519'));
    h.setNow('2026-10-27T08:59:59+08:00');
    h.c.publish();
    assert.match(item().label, /8\.90%/);
    h.c.emitter.fired.length = 0;
    h.setNow('2026-10-27T09:00:00+08:00');
    h.c.tick();
    assert.match(item().label, /0\.00%.*11\.30.*贵州茅台/);
    assert.equal(item().description, '待今日行情');
    assert.match(item().tooltip.value, /不是实时涨跌幅/);
    assert.match(item().tooltip.value, /上个交易日收盘价：11\.30/);
    assert.match(h.c.status.text, /11\.30.*0\.00%.*待今日行情/);
    assert.ok(h.c.emitter.fired.some((e) => e?.symbol === 'sh600519'));
    assert.equal(h.c.quotes.get('sh600519'), old);
    h.c.quotes.set('sh600519', quote('sh600519', '贵州茅台', '11.30', '8.9', '20261026143000'));
    assert.match(item().label, /0\.00%.*—/);
    h.c.quotes.set('sh600519', quote('sh600519', '贵州茅台', '11.50', '2.68', '20261027091000'));
    assert.match(item().label, /0\.00%.*11\.20/);
    h.c.quotes.set('sh600519', quote('sh600519', '贵州茅台', '11.50', '2.68', '20261027091501'));
    h.setNow('2026-10-27T09:15:02+08:00');
    h.c.publish();
    assert.match(item().label, /2\.68%.*11\.50/);
    h.c.quotes.set('sh600519', old);
    h.setNow('2026-10-31T09:00:00+08:00');
    assert.match(item().label, /8\.90%/);
    h.setNow('2026-10-27T09:00:00+08:00');
    h.c.config.closedDates = ['2026-10-27'];
    assert.match(item().label, /8\.90%/);
  } finally {
    h.c.dispose();
  }
});

test('重启后最近交易日的收盘缓存正常显示，悬停保留缓存和行情时间，盘外不请求', async () => {
  for (const [now, timestamp, extra] of [
    ['2026-12-09T15:00:00+08:00', '20261209150000', {}],
    ['2026-12-09T19:00:00+08:00', '20261209150130', {}],
    ['2026-12-10T08:59:59+08:00', '20261209150130', {}],
    ['2026-12-12T10:00:00+08:00', '20261211150130', {}],
    ['2026-12-14T08:59:59+08:00', '20261211150130', {}],
    ['2026-10-03T10:00:00+08:00', '20260930150130', {}],
    [
      '2026-12-09T15:30:00+08:00',
      '20261207150130',
      { 'aShareTurnover.additionalClosedDates': ['2026-12-08', '2026-12-09'] }
    ]
  ]) {
    const previous = quote('sh000001', '上证指数', '11.30', '0.89', timestamp);
    const h = setup(extra, undefined, [previous]);
    try {
      h.setNow(now);
      h.c.start();
      await h.c.tick();
      assert.equal(h.calls(), 0, now);
      assert.equal(h.c.stale('sh000001'), true, '缓存对提醒等其他功能仍然不是实时行情');
      assert.match(h.c.status.text, /\[上证指数\] 11\.30 \(\+0\.89%\)/, now);
      assert.doesNotMatch(h.c.status.text, /未更新|triangle-|warning/, now);
      assert.equal(h.c.status.color.id, 'charts.red', now);
      assert.match(h.c.status.tooltip.value, /最近交易日收盘行情，来自缓存/, now);
      assert.match(h.c.status.tooltip.value, new RegExp(`行情时间：${previous.date} 15:0[01]:`), now);
      assert.doesNotMatch(h.c.status.tooltip.value, /行情未更新/, now);
    } finally {
      h.c.dispose();
    }
  }
});

test('盘中旧价、未来时间、非最近交易日、缺失字段不能冒充收盘行情', () => {
  const today = '20261209150000';
  const valid = quote('sh000001', '上证指数', '11.30', '0.89', today);
  for (const [name, value, now] of [
    ['收盘前旧价', quote('sh000001', '上证指数', '11.30', '0.89', '20261209145959'), '2026-12-09T16:00:00+08:00'],
    ['未来行情', quote('sh000001', '上证指数', '11.30', '0.89', '20261209160100'), '2026-12-09T16:00:00+08:00'],
    ['非最近交易日', quote('sh000001', '上证指数', '11.30', '0.89', '20261208150000'), '2026-12-09T16:00:00+08:00'],
    ['无价格', { ...valid, price: null, priceText: '—' }, '2026-12-09T16:00:00+08:00'],
    ['价格字段不一致', { ...valid, priceText: '1.00' }, '2026-12-09T16:00:00+08:00'],
    ['无涨跌幅', { ...valid, percent: null }, '2026-12-09T16:00:00+08:00'],
    ['无效时间', { ...valid, timestamp: '20261209156100' }, '2026-12-09T16:00:00+08:00']
  ]) {
    const h = setup({}, undefined, [value]);
    try {
      h.setNow(now);
      h.c.publish();
      assert.match(h.c.status.text, /未更新/, name);
      assert.equal(h.c.status.color, undefined, name);
      assert.doesNotMatch(h.c.status.tooltip.value, /最近交易日收盘行情/, name);
    } finally {
      h.c.dispose();
    }
  }
});

test('上证指数无须加入自选，跨周一09:00自动按昨收归零，重启、恢复显示与选择器一致', async () => {
  const index = 'sh000001';
  const close = quote(index, '上证指数', '3629.10', '-0.65', '20261211150100');
  for (const start of ['08:59:59', '09:12:00', '09:24:59']) {
    const h = setup({}, undefined, [close]);
    try {
      h.setNow('2026-12-14T' + start + '+08:00');
      h.c.start();
      if (start === '08:59:59') {
        assert.equal(h.c.status.text, '[上证指数] 3629.10 (-0.65%)');
        h.setNow('2026-12-14T09:00:00+08:00');
        await h.c.tick();
      }
      assert.match(h.c.status.text, /^\[上证指数\] 3629\.10 \(0\.00%\)/);
      h.c.setHidden(true);
      h.setNow('2026-12-14T09:24:59+08:00');
      h.c.setHidden(false);
      await h.c.tick();
      assert.match(h.c.status.text, /3629\.10 \(0\.00%\)/);
      assert.equal(h.c.status.color, undefined);
      assert.match(h.c.status.tooltip.value, /上个交易日收盘价：3629\.10/);
      assert.doesNotMatch(h.c.status.text + h.c.status.tooltip.value, /未更新|-0\.65%/);
      let entries;
      h.api.window.showQuickPick = async (items) => {
        entries = items;
      };
      await h.c.selectStatus();
      assert.match(entries[0].description, /3629\.10\s+0\.00%.*当前显示/);
      assert.equal(h.c.stale(index), true);
      assert.equal(h.c.quotes.get(index).percent, -0.65);
      assert.equal(h.store.get('stockQuotes')[0].percent, -0.65);
      assert.equal(h.calls(), 0);
    } finally {
      h.c.dispose();
    }
  }
});

test('盘前只认上一交易日的可靠收盘，跳过节假日和自定义休市，缺失时不猜点位', async () => {
  const close = quote('sh000001', '上证指数', '3629.10', '-0.65', '20260930150100');
  for (const [cached, price] of [
    [close, '3629.10'],
    [undefined, '—'],
    [{ ...close, date: '2026-09-29', timestamp: '20260929150100' }, '—'],
    [{ ...close, timestamp: '20260930145959' }, '—'],
    [{ ...close, timestamp: '20260930156700' }, '—'],
    [{ ...close, priceText: '3688.00' }, '—']
  ]) {
    const h = setup({ 'aShareTurnover.additionalClosedDates': ['2026-10-08'] }, undefined, cached ? [cached] : []);
    try {
      h.setNow('2026-10-08T09:20:00+08:00');
      h.c.start();
      if (cached === close) assert.equal(h.c.status.text, '[上证指数] 3629.10 (-0.65%)');
      h.setNow('2026-10-09T09:20:00+08:00');
      await h.c.tick();
      assert.equal(h.c.status.text, `[上证指数] ${price} (0.00%) · 待今日行情`);
      assert.equal(h.calls(), 0);
    } finally {
      h.c.dispose();
    }
  }
});

test('盘前手动刷新只取指数昨收，09:25后等有效报价，失败和延迟不带回旧涨跌幅', async () => {
  const index = 'sh000001';
  const early = quote(index, '上证指数', '11.30', '0.89', '20261214092000');
  let result = early;
  const h = setup({}, async () => {
    if (!result) throw new Error('接口暂不可用');
    return { quotes: new Map([[index, result]]), errors: new Map() };
  });
  try {
    h.setNow('2026-12-14T09:20:00+08:00');
    await h.c.refresh(true);
    assert.match(h.c.status.text, /11\.20 \(0\.00%\)/);
    assert.equal(h.c.stale(index), true);
    result = null;
    h.setNow('2026-12-14T09:25:00+08:00');
    await h.c.tick();
    assert.equal(h.c.status.text, '[上证指数] 获取失败');
    assert.match(h.c.status.tooltip.value, /接口暂不可用/);
    result = early;
    h.setNow('2026-12-14T09:25:10+08:00');
    await h.c.tick();
    assert.equal(h.c.status.text, '[上证指数] 待获取');
    result = quote(index, '上证指数', '11.50', '2.68', '20261214092500');
    h.setNow('2026-12-14T09:25:20+08:00');
    await h.c.tick();
    assert.equal(h.c.status.text, '[上证指数] 11.50 (+2.68%)');
    assert.equal(h.c.status.color.id, 'charts.red');
    assert.equal(h.c.stale(index), false);
    assert.equal(h.calls(), 4);
  } finally {
    h.c.dispose();
  }
});

test('指数自选、轮播和分组排序同步归零，竞价只取个股和 ETF，09:25 再取指数', async () => {
  const indices = ['sh000001', 'sh000300', 'sz399001', 'sz399006', 'bj899050'];
  const auction = ['sz' + '000001', 'sh510300'];
  const symbols = [...indices, ...auction];
  const batches = [];
  const h = setup(
    {
      'aShareTurnover.stocks.symbols': symbols,
      'aShareTurnover.stocks.sortBy': 'percentDesc',
      'aShareTurnover.stocks.groups': [{ id: 'g', name: '观察', symbols }],
      'aShareTurnover.stocks.statusBarRotation': 'group',
      'aShareTurnover.stocks.statusBarRotationGroup': 'g',
      'aShareTurnover.stocks.statusBarRotationIntervalSeconds': 1
    },
    async (batch) => {
      batches.push(batch);
      const stamp = batches.length === 1 ? '20261214091500' : '20261214092500';
      return { quotes: new Map(batch.map((s) => [s, quote(s, s, '11.50', '2.68', stamp)])), errors: new Map() };
    },
    symbols.map((s) => quote(s, s, '11.30', '5.00', '20261211150000'))
  );
  try {
    h.setNow('2026-12-14T09:15:00+08:00');
    await h.c.tick();
    assert.deepEqual(batches, [auction]);
    assert.deepEqual(h.c.grouping.children('g').map((e) => e.symbol), [...auction, ...indices]);
    for (const [i, symbol] of indices.entries()) {
      h.setNow('2026-12-14T09:15:0' + i + '+08:00');
      await h.c.tick();
      assert.equal(h.c.displayedStatusSymbol(), symbol);
      assert.match(h.c.status.text, /11\.30 \(0\.00%\)/);
      const item = h.c.getTreeItem(h.c.element(symbol));
      assert.match(item.label, /0\.00%.*11\.30/);
      assert.equal(item.iconPath.id, 'dash');
      assert.doesNotMatch(item.tooltip.value, /未更新|5\.00%/);
    }
    h.setNow('2026-12-14T09:25:00+08:00');
    await h.c.tick();
    assert.deepEqual(batches, [auction, symbols]);
    for (const s of indices) assert.match(h.c.getTreeItem(h.c.element(s)).label, /\+2\.68%.*11\.50/);
  } finally {
    h.c.dispose();
  }
});

test('仅自选指数时暂停、恢复及切换固定指数不提前请求，旧日报价不能恢复涨跌幅', async () => {
  const symbol = 'sh000300';
  const previous = quote(symbol, '沪深300', '4000.00', '-2.00', '20261211150100');
  const h = setup(
    { 'aShareTurnover.stocks.symbols': [symbol] },
    async () => ({ quotes: new Map([[symbol, previous]]), errors: new Map() }),
    [previous]
  );
  try {
    h.setNow('2026-12-14T09:23:45+08:00');
    h.c.start();
    await h.c.togglePause();
    await h.c.selectStatus(symbol);
    assert.match(h.c.status.text, /沪深300.*4000\.00 \(0\.00%\)/);
    assert.match(h.c.status.tooltip.value, /暂停/);
    await h.c.togglePause();
    assert.equal(h.calls(), 0);
    h.setNow('2026-12-14T09:25:00+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 1);
    assert.equal(h.c.status.text, '[沪深300] 待获取');
    assert.doesNotMatch(h.c.getTreeItem(h.c.element(symbol)).label, /-2\.00%/);
  } finally {
    h.c.dispose();
  }
});

test('收盘缓存已有效时，手动刷新失败的原因保留在悬停中', async () => {
  const previous = quote('sh000001', '上证指数', '11.30', '0.89', '20261209150100');
  const h = setup(
    {},
    async () => {
      throw new Error('行情请求失败');
    },
    [previous]
  );
  try {
    h.setNow('2026-12-09T16:00:00+08:00');
    await h.c.refresh(true);
    assert.equal(h.calls(), 1);
    assert.equal(h.c.stale('sh000001'), true);
    assert.doesNotMatch(h.c.status.text, /未更新/);
    assert.match(h.c.status.tooltip.value, /最近交易日收盘行情，来自缓存/);
    assert.match(h.c.status.tooltip.value, /行情请求失败/);
    assert.equal(h.c.status.color.id, 'charts.red');
  } finally {
    h.c.dispose();
  }
});

test('收盘后内存中的盘中旧价仍提示未更新，新的收盘行情恢复正常', () => {
  const h = setup();
  try {
    h.setNow('2026-12-09T15:02:00+08:00');
    h.c.quotes.set('sh000001', quote('sh000001', '上证指数', '11.30', '0.89', '20261209145959'));
    h.c.publish();
    assert.match(h.c.status.text, /未更新/);
    assert.match(h.c.status.tooltip.value, /行情未更新/);
    h.c.quotes.set('sh000001', quote('sh000001', '上证指数', '11.31', '0.98', '20261209150100'));
    h.c.publish();
    assert.doesNotMatch(h.c.status.text, /未更新/);
    assert.match(h.c.status.tooltip.value, /最近交易日收盘行情/);
    assert.doesNotMatch(h.c.status.tooltip.value, /来自缓存/);
    assert.equal(h.calls(), 0);
  } finally {
    h.c.dispose();
  }
});

test('A股底部指数和自选保留价格、涨跌幅和颜色，去掉方向图标', () => {
  const h = setup({ 'aShareTurnover.stocks.symbols': ['sh600519'] });
  try {
    for (const [symbol, percent, color] of [
      ['sh000001', '2.34', 'charts.red'],
      ['sh600519', '-1.23', 'charts.green'],
      ['sh600519', '0', undefined]
    ]) {
      h.c.config.selected = symbol;
      h.c.quotes.set(symbol, quote(symbol, symbol === 'sh000001' ? '上证指数' : '贵州茅台', '11.30', percent));
      h.c.publish();
      assert.match(
        h.c.status.text,
        new RegExp(`11\\.30 \\(${percent === '2.34' ? '\\+2\\.34%' : percent === '-1.23' ? '-1\\.23%' : '0\\.00%'}\\)`)
      );
      assert.doesNotMatch(h.c.status.text, /\$\(triangle-|\$\(dash\)/);
      assert.equal(h.c.status.color?.id, color);
    }
    h.c.quotes.set('sh600519', quote('sh600519', '贵州茅台', '11.30', '0', '20261026150000'));
    h.setNow('2026-10-27T09:00:00+08:00');
    h.c.publish();
    assert.match(h.c.status.text, /11\.30 \(0\.00%\) · 待今日行情/);
    assert.doesNotMatch(h.c.status.text, /\$\(dash\)/);
  } finally {
    h.c.dispose();
  }
});

test('自选配色即时同步 A 股港美股和状态栏，不重复请求行情；默认和中性色可恢复', async () => {
  const h = setup({
    'aShareTurnover.stocks.symbols': ['sh600519', 'sz000001'],
    'aShareTurnover.stocks.hkSymbols': ['hk00700'],
    'aShareTurnover.stocks.usSymbols': ['usAAPL']
  });
  const svg = (icon) => Buffer.from(icon.dark.toString().split(',')[1], 'base64').toString();
  try {
    await h.c.refresh();
    const requests = h.calls();
    h.c.quotes.set('sz000001', quote('sz000001', '下跌股', '10', '-2'));
    for (const [symbol, percent] of [
      ['hk00700', 1],
      ['usAAPL', -1]
    ])
      h.c.overseas.quotes.set(symbol, { ...quote('sh600519'), symbol, percent });
    const up = () => h.c.getTreeItem(h.c.element('sh600519')).iconPath;
    const down = () => h.c.getTreeItem(h.c.element('sz000001')).iconPath;
    assert.equal(h.c.status.color.id, 'charts.red');
    await h.c.updateSetting('stocks.upColor', '#FFD166');
    await h.c.updateSetting('stocks.downColor', '#5B9DFF');
    h.c.emitter.fired.length = 0;
    await h.c.updateSetting('stocks.colorMode', 'custom');
    assert.ok(h.c.emitter.fired.includes(undefined));
    assert.match(svg(up()), /stroke="#ffd166"/);
    assert.match(svg(down()), /stroke="#5b9dff"/);
    assert.equal(up().light.toString(), up().dark.toString()); // SVG paint survives selected-row foreground.
    assert.equal(h.c.status.color, '#ffd166');
    for (const [market, symbol, color] of [
      ['hk', 'hk00700', '#ffd166'],
      ['us', 'usAAPL', '#5b9dff']
    ]) {
      const item = h.c.getTreeItem({ kind: 'overseasStock', market, symbol });
      assert.ok(svg(item.iconPath).includes(color));
    }
    // A direct settings.json edit uses the same redraw path.
    await h.api.workspace.getConfiguration('aShareTurnover').update('stocks.colorMode', 'neutral');
    assert.equal(up().id, 'chevron-up');
    assert.equal(down().id, 'chevron-down');
    assert.equal(h.c.status.color, undefined);
    assert.match(h.c.status.text, /\(\+0\.89%\)/);
    assert.doesNotMatch(h.c.status.text, /\$\(triangle-/);
    await h.c.updateSetting('stocks.colorMode', 'redUpGreenDown');
    assert.equal(up().dark, 'file:///extension/media/trend-up-dark.svg');
    assert.equal(h.c.status.color.id, 'charts.red');
    assert.equal(h.calls(), requests);
  } finally {
    h.c.dispose();
  }
});

test('自定义色不将缺失、平盘、暂停或过期报价染色，非法颜色安全回退', async () => {
  const h = setup({
    'aShareTurnover.stocks.colorMode': 'custom',
    'aShareTurnover.stocks.upColor': '"><script/>',
    'aShareTurnover.stocks.downColor': '#123456'
  });
  try {
    h.c.publish();
    assert.equal(h.c.status.color, undefined);
    await h.c.refresh();
    assert.equal(h.c.status.color, '#f14c4c');
    h.c.quotes.set('sh000001', quote('sh000001', '上证指数', '10', '-1'));
    h.c.publish();
    assert.equal(h.c.status.color, '#123456');
    h.c.quotes.set('sh000001', quote('sh000001', '上证指数', '10', '0'));
    h.c.publish();
    assert.equal(h.c.status.color, undefined);
    h.c.quotes.set('sh000001', quote('sh000001'));
    h.c.paused = true;
    h.c.publish();
    assert.equal(h.c.status.color, undefined);
    h.c.paused = false;
    h.setNow('2026-10-27T10:30:00+08:00');
    h.c.publish();
    assert.equal(h.c.status.color, undefined);
  } finally {
    h.c.dispose();
  }
});
test('设置页的添加A股入口只搜索A股，不把港美股加入错误分组', async () => {
  const h = setup();
  let pending;
  try {
    h.c.search.searchAll = async () => [
      { symbol: 'sh600105', name: '永鼎股份', market: 'a' },
      { symbol: 'hk00700', name: '腾讯', market: 'hk' },
      { symbol: 'usAAPL', name: '苹果', market: 'us' }
    ];
    pending = h.c.searchAndAdd('', 'a');
    const picker = h.pickers.at(-1);
    assert.match(picker.title, /A 股/);
    picker.change('00700');
    assert.equal(picker.items.length, 0);
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.deepEqual(
      picker.items.map((item) => item.market),
      ['a']
    );
    picker.hide();
    await pending;
  } finally {
    h.c.dispose();
  }
});
function drag(h, symbols) {
  const controller = dragController(h),
    transfer = new Map();
  controller.handleDrag(
    symbols.map((s) => h.c.element(s)),
    transfer,
    { isCancellationRequested: false }
  );
  return transfer;
}

test('拖动向上向下或分组末尾排序，刷新与重启保留顺序且不额外请求行情', async () => {
  const h = setup({ 'aShareTurnover.stocks.symbols': ['sh600519', 'sz000001', 'sz300750', 'sh510300'] });
  try {
    await h.c.refresh();
    const before = h.calls(),
      controller = dragController(h),
      token = { isCancellationRequested: false };
    await controller.handleDrop(h.c.element('sz000001'), drag(h, ['sh510300']), token);
    assert.deepEqual(h.c.config.symbols, ['sh600519', 'sh510300', 'sz000001', 'sz300750']);
    await controller.handleDrop(h.c.element('sz300750'), drag(h, ['sh600519']), token);
    assert.deepEqual(h.c.config.symbols, ['sh510300', 'sz000001', 'sz300750', 'sh600519']);
    await controller.handleDrop(h.c.group, drag(h, ['sz000001']), token);
    assert.deepEqual(
      h.c.getChildren(h.c.group).map((e) => e.symbol),
      ['sh510300', 'sz300750', 'sh600519', 'sz000001']
    );
    assert.equal(h.calls(), before);
    await h.c.refresh();
    assert.deepEqual(
      h.c.getChildren(h.c.group).map((e) => e.symbol),
      ['sh510300', 'sz300750', 'sh600519', 'sz000001']
    );
    const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
    const restored = new WatchlistController(h.context);
    try {
      assert.deepEqual(restored.config.symbols, h.c.config.symbols);
    } finally {
      restored.dispose();
    }
  } finally {
    h.c.dispose();
  }
});

test('盘前拖动按归零后的可见顺序保存，不按昨日涨跌幅重排', async () => {
  const symbols = ['sh000001', 'sh600519', 'sh510300'];
  const h = setup(
    { 'aShareTurnover.stocks.symbols': symbols, 'aShareTurnover.stocks.sortBy': 'percentDesc' },
    undefined,
    symbols.map((symbol, i) => quote(symbol, symbol, '11.30', String(i), '20261211150100'))
  );
  try {
    h.setNow('2026-12-14T09:10:00+08:00');
    assert.deepEqual(h.c.getChildren(h.c.group).map((e) => e.symbol), symbols);
    await dragController(h).handleDrop(h.c.element(symbols[1]), drag(h, [symbols[2]]), { isCancellationRequested: false });
    assert.deepEqual(h.c.config.symbols, [symbols[0], symbols[2], symbols[1]]);
    assert.equal(h.calls(), 0);
  } finally {
    h.c.dispose();
  }
});

test('按涨幅排序时拖动以当前显示顺序为基础并切回手动排序', async () => {
  const h = setup({
    'aShareTurnover.stocks.symbols': ['sh600519', 'sz000001', 'sz300750'],
    'aShareTurnover.stocks.sortBy': 'percentDesc'
  });
  try {
    h.c.quotes.set('sh600519', quote('sh600519', '茅台', '10', '1'));
    h.c.quotes.set('sz000001', quote('sz000001', '平安', '10', '3'));
    h.c.quotes.set('sz300750', quote('sz300750', '宁德', '10', '2'));
    assert.deepEqual(
      h.c.getChildren(h.c.group).map((e) => e.symbol),
      ['sz000001', 'sz300750', 'sh600519']
    );
    await dragController(h).handleDrop(h.c.element('sz000001'), drag(h, ['sh600519']), {
      isCancellationRequested: false
    });
    assert.deepEqual(h.c.config.symbols, ['sh600519', 'sz000001', 'sz300750']);
    assert.equal(h.c.config.sortBy, 'manual');
    h.c.quotes.set('sz000001', quote('sz000001', '平安', '10', '-9'));
    h.c.publish(false);
    assert.deepEqual(
      h.c.getChildren(h.c.group).map((e) => e.symbol),
      ['sh600519', 'sz000001', 'sz300750']
    );
    assert.equal(h.values.get('aShareTurnover.stocks.sortBy'), 'manual');
  } finally {
    h.c.dispose();
  }
});

test('设置不可写时拖拽顺序使用持久存储；错误来源、取消和无效目标不修改', async () => {
  const h = setup({ 'aShareTurnover.stocks.symbols': ['sh600519', 'sz000001', 'sz300750'] });
  h.c.paused = true;
  try {
    const original = h.api.workspace.getConfiguration;
    h.api.workspace.getConfiguration = (...args) => ({
      ...original(...args),
      update: async () => {
        throw new Error('只读');
      }
    });
    const d = dragController(h),
      valid = drag(h, ['sz300750']),
      token = { isCancellationRequested: false };
    await d.handleDrop(h.c.element('sh600519'), valid, { isCancellationRequested: true });
    await d.handleDrop(h.c.element('sh600519'), new Map(), token);
    await d.handleDrop(
      h.c.element('sh600519'),
      new Map([[d.dropMimeTypes[0], new h.api.DataTransferItem({ owner: {}, symbols: ['sz300750'] })]]),
      token
    );
    await d.handleDrop({ kind: 'stock', symbol: 'sh999999' }, valid, token);
    await d.handleDrop(h.c.element('sz300750'), valid, token);
    assert.deepEqual(h.c.config.symbols, ['sh600519', 'sz000001', 'sz300750']);
    const group = new Map();
    d.handleDrag([h.c.group], group, token);
    assert.equal(group.size, 0);
    await d.handleDrop(h.c.element('sh600519'), valid, token);
    assert.deepEqual(h.store.get('stockSettingsFallback')['stocks.symbols'], ['sz300750', 'sh600519', 'sz000001']);
    const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
    const restored = new WatchlistController(h.context);
    try {
      assert.deepEqual(restored.config.symbols, ['sz300750', 'sh600519', 'sz000001']);
    } finally {
      restored.dispose();
    }
  } finally {
    h.c.dispose();
  }
});

test('连续拖拽顺序按操作依次保存，途中添加的股票不会被旧拖拽覆盖', async () => {
  const h = setup({ 'aShareTurnover.stocks.symbols': ['sh600519', 'sz000001', 'sz300750'] });
  h.c.paused = true;
  try {
    const original = h.c.settings.set.bind(h.c.settings);
    let release, entered;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    h.c.settings.set = async (key, value) => {
      if (!release) {
        await new Promise((resolve) => {
          release = resolve;
          entered();
        });
      }
      return original(key, value);
    };
    const token = { isCancellationRequested: false },
      d = dragController(h);
    const one = d.handleDrop(h.c.element('sh600519'), drag(h, ['sz300750']), token);
    await started;
    const two = d.handleDrop(h.c.element('sz000001'), drag(h, ['sz300750']), token);
    const added = h.c.add('sh510300');
    release();
    await Promise.all([one, two, added]);
    assert.deepEqual(h.c.config.symbols, ['sh600519', 'sz000001', 'sz300750', 'sh510300']);
    await d.handleDrop(h.c.group, drag(h, ['sh600519']), token);
    assert.deepEqual(h.c.config.symbols, ['sz000001', 'sz300750', 'sh510300', 'sh600519']);
  } finally {
    h.c.dispose();
  }
});
test('没有自选时仍获取上证指数并在底部显示', async () => {
  const h = setup();
  try {
    await h.c.refresh();
    assert.match(h.c.status.text, /上证指数.*11.30.*\+0.89%/);
    assert.equal(h.c.getChildren().length, 3);
  } finally {
    h.c.dispose();
  }
});
test('通过股票代码批量添加且保存，选择底部个股，删除后恢复上证指数', async () => {
  const h = setup();
  try {
    await h.c.add('600519, 000001, sh600519');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.c.config.symbols, ['sh600519', 'sz000001']);
    await h.c.selectStatus('sz000001');
    await new Promise((r) => setImmediate(r));
    assert.equal(h.c.config.selected, 'sz000001');
    await h.c.remove('sz000001');
    await new Promise((r) => setImmediate(r));
    assert.equal(h.c.config.selected, 'sh000001');
    assert.deepEqual(h.c.config.symbols, ['sh600519']);
  } finally {
    h.c.dispose();
  }
});
test('自选行使用稳定对象、名称现价涨跌幅及红绿图标', async () => {
  const h = setup({ 'aShareTurnover.stocks.symbols': ['600519', '000001'] });
  try {
    await h.c.refresh();
    const group = h.c.getChildren()[0],
      rows = h.c.getChildren(group);
    assert.equal(h.c.getChildren(group)[0], rows[0]);
    assert.equal(h.c.getParent(rows[0]), group);
    const item = h.c.getTreeItem(rows[0]);
    assert.match(item.label, /\+0.89%.*11.30.*测试股/);
    assert.equal(item.iconPath.dark, 'file:///extension/media/trend-up-dark.svg');
    assert.equal(item.iconPath.light, 'file:///extension/media/trend-up-light.svg');
    assert.deepEqual(item.command, {
      command: 'welove42.aShareTurnover.stocks.openChart',
      title: '查看详细行情图表',
      arguments: ['sh600519']
    });
    h.c.quotes.set('sz000001', quote('sz000001', '下跌股', '10.00', '-2.00'));
    assert.equal(h.c.getTreeItem(rows[1]).iconPath.dark, 'file:///extension/media/trend-down-dark.svg');
    assert.equal(h.c.getTreeItem(rows[1]).iconPath.light, 'file:///extension/media/trend-down-light.svg');
    h.c.quotes.set('sz000001', quote('sz000001', '平盘股', '11.20', '0.00'));
    assert.equal(h.c.getTreeItem(rows[1]).iconPath.id, 'dash');
    h.c.errors.set('sz000001', '请求失败');
    assert.equal(h.c.getTreeItem(rows[1]).iconPath.id, 'warning');
  } finally {
    h.c.dispose();
  }
});

test('旧清单未注册配置或用户设置不可写时，添加选择删除使用持久存储并能重新读取', async () => {
  const h = setup();
  h.c.paused = true;
  try {
    const original = h.api.workspace.getConfiguration;
    h.api.workspace.getConfiguration = (...args) => ({
      ...original(...args),
      update: async () => {
        throw new Error('没有注册配置 aShareTurnover.stocks.symbols');
      }
    });
    await h.c.add('600519,000001');
    assert.deepEqual(h.c.config.symbols, ['sh600519', 'sz000001']);
    await h.c.selectStatus('sz000001');
    assert.equal(h.c.config.selected, 'sz000001');
    const { StockSettings } = h.load('../dist/features/watchlist/settings.js');
    const restored = new StockSettings(h.context);
    assert.deepEqual(restored.get('stocks.symbols', []), ['sh600519', 'sz000001']);
    await h.c.remove('sz000001');
    assert.equal(h.c.config.selected, 'sh000001');
    assert.deepEqual(h.c.config.symbols, ['sh600519']);
    h.api.workspace.getConfiguration = original;
    await h.c.add('300750');
    assert.deepEqual(h.c.config.symbols, ['sh600519', 'sz300750']);
    assert.equal(Object.hasOwn(h.store.get('stockSettingsFallback'), 'stocks.symbols'), false);
  } finally {
    h.c.dispose();
  }
});

test('中文名搜索列出候选并添加；新输入取消旧搜索，迟到结果不覆盖', async () => {
  const h = setup();
  h.c.paused = true;
  const requests = [];
  h.c.search = { search: (query, signal) => new Promise((resolve) => requests.push({ query, signal, resolve })) };
  try {
    const done = h.c.add();
    const picker = h.pickers[0];
    picker.change('平安');
    await new Promise((r) => setTimeout(r, 330));
    assert.equal(requests[0].query, '平安');
    picker.change('茅台');
    assert.equal(requests[0].signal.aborted, true);
    await new Promise((r) => setTimeout(r, 330));
    requests[1].resolve([{ symbol: 'sh600519', name: '贵州茅台', pinyin: 'gzmt' }]);
    await new Promise((r) => setImmediate(r));
    requests[0].resolve([{ symbol: 'sz000001', name: '平安银行', pinyin: 'payh' }]);
    await new Promise((r) => setImmediate(r));
    assert.equal(picker.items[0].label, '贵州茅台');
    assert.equal(picker.activeItems[0], picker.items[0]);
    picker.accept();
    await done;
    assert.deepEqual(h.c.config.symbols, ['sh600519']);
    assert.equal(picker.disposed, true);
  } finally {
    h.c.dispose();
  }
});

test('搜索不可用时完整代码仍可直接添加；取消窗口不添加任何股票', async () => {
  const h = setup();
  h.c.paused = true;
  try {
    const first = h.c.add();
    let picker = h.pickers[0];
    picker.change('600519.SH');
    assert.equal(picker.items[0].alwaysShow, true);
    assert.deepEqual(picker.items[0].symbols, ['sh600519']);
    picker.selectedItems = [picker.items[0]];
    picker.accept();
    await first;
    assert.deepEqual(h.c.config.symbols, ['sh600519']);
    const second = h.c.add();
    picker = h.pickers[1];
    picker.change('平安');
    picker.hide();
    await second;
    assert.deepEqual(h.c.config.symbols, ['sh600519']);
  } finally {
    h.c.dispose();
  }
});
test('选中个股后点击标题栏加号会打开搜索，确认名称候选后才添加', async () => {
  const h = setup({ 'aShareTurnover.stocks.symbols': ['sh600105'] });
  h.c.paused = true;
  h.c.search = { search: async () => [{ symbol: 'sh600519', name: '贵州茅台', pinyin: 'gzmt' }] };
  try {
    const done = h.c.add(h.c.element('sh600105'));
    const picker = h.pickers[0];
    assert.ok(picker, '标题栏传入选中的股票对象时仍应打开搜索框');
    assert.equal(picker.title, '搜索并添加自选股');
    assert.deepEqual(h.c.config.symbols, ['sh600105']);
    picker.change('贵州茅台');
    await new Promise((r) => setTimeout(r, 330));
    assert.equal(picker.items[0].label, '贵州茅台');
    picker.accept();
    await done;
    assert.deepEqual(h.c.config.symbols, ['sh600105', 'sh600519']);
  } finally {
    h.c.dispose();
  }
});
for (const [label, input] of [
  ['分组行', { kind: 'group' }],
  [
    '视图上下文',
    { $treeViewId: 'welove42.aShareTurnover.marketWatch', $focusedTreeItem: true, $selectedTreeItems: true }
  ],
  ['空上下文', null]
])
  test(`加号收到${label}时打开搜索，取消不改变自选`, async () => {
    const h = setup({ 'aShareTurnover.stocks.symbols': ['sh600105'] });
    h.c.paused = true;
    try {
      const done = h.c.add(input);
      const picker = h.pickers[0];
      assert.ok(picker);
      picker.hide();
      await done;
      assert.deepEqual(h.c.config.symbols, ['sh600105']);
      assert.equal(h.store.has('stockSettingsFallback'), false);
    } finally {
      h.c.dispose();
    }
  });
test('每10秒请求一次，闲置检查不更新底部悬浮或重复触发行刷新', async () => {
  const h = setup({ 'aShareTurnover.stocks.symbols': ['600519'] });
  try {
    await h.c.refresh();
    h.c.phaseKey = '2026-10-26trading';
    const writes = { ...h.c.status.writes },
      events = h.c.emitter.fired.length;
    h.setNow('2026-10-26T10:30:39+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 1);
    assert.deepEqual(h.c.status.writes, writes);
    assert.equal(h.c.emitter.fired.length, events);
    h.setNow('2026-10-26T10:30:40+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 2);
  } finally {
    h.c.dispose();
  }
});
test('盘前09:15自动开始每10秒刷新，自选行和底部个股同步更新，09:25至09:30继续刷新', async () => {
  let stamp = '20261026091459',
    price = '11.30',
    percent = '0.89';
  const h = setup(
    { 'aShareTurnover.stocks.symbols': ['sh600105'], 'aShareTurnover.stocks.statusBarSymbol': 'sh600105' },
    async (symbols) => ({
      quotes: new Map(symbols.map((s) => [s, quote(s, '永鼎股份', price, percent, stamp)])),
      errors: new Map()
    })
  );
  try {
    h.setNow('2026-10-26T09:14:59+08:00');
    h.c.phaseKey = '2026-10-26before';
    await h.c.refresh(true);
    stamp = '20261026091500';
    price = '11.50';
    percent = '2.68';
    h.setNow('2026-10-26T09:15:00+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 2);
    assert.match(h.c.tree.description, /集合竞价.*10秒刷新/);
    assert.match(h.c.getTreeItem(h.c.element('sh600105')).label, /\+2.68%.*11.50/);
    assert.match(h.c.status.text, /11.50.*\+2.68%/);
    h.setNow('2026-10-26T09:15:09+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 2);
    stamp = '20261026091510';
    h.setNow('2026-10-26T09:15:10+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 3);
    stamp = '20261026092500';
    h.setNow('2026-10-26T09:25:00+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 4);
    assert.match(h.c.tree.description, /待开盘.*10秒刷新/);
    h.setNow('2026-10-26T09:25:10+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 5);
    h.setNow('2026-10-26T09:29:59+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 6);
    stamp = '20261026093000';
    h.setNow('2026-10-26T09:30:00+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 7);
    assert.match(h.c.tree.description, /交易中/);
  } finally {
    h.c.dispose();
  }
});
test('集合竞价的报价过期按竞价分钟判断，09:25至09:30等待阶段不误报过期', async () => {
  const h = setup();
  try {
    h.c.quotes.set('sh000001', quote('sh000001', '指数', '11.30', '0.89', '20261026091500'));
    h.setNow('2026-10-26T09:18:00+08:00');
    assert.equal(h.c.stale('sh000001'), true);
    h.c.quotes.set('sh000001', quote('sh000001', '指数', '11.30', '0.89', '20261026092500'));
    h.setNow('2026-10-26T09:29:59+08:00');
    assert.equal(h.c.stale('sh000001'), false);
    h.setNow('2026-10-26T09:30:00+08:00');
    assert.equal(h.c.stale('sh000001'), false);
    h.setNow('2026-10-26T09:33:00+08:00');
    assert.equal(h.c.stale('sh000001'), true);
  } finally {
    h.c.dispose();
  }
});
test('盘前失败保留报价并按10秒重试；暂停不请求，旧总开关不影响恢复', async () => {
  let fail = false;
  const h = setup({ 'aShareTurnover.stocks.symbols': ['sh600105'] }, async (symbols) => {
    if (fail) throw new Error('临时断网');
    return {
      quotes: new Map(symbols.map((s) => [s, quote(s, '指数', '11.30', '0.89', '20261026092000')])),
      errors: new Map()
    };
  });
  try {
    h.setNow('2026-10-26T09:20:00+08:00');
    h.c.phaseKey = '2026-10-26auction';
    await h.c.tick();
    assert.equal(h.calls(), 1);
    fail = true;
    h.setNow('2026-10-26T09:20:10+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 2);
    assert.equal(h.c.errors.get('sh600105'), '临时断网');
    assert.ok(h.c.quotes.has('sh600105'));
    fail = false;
    h.setNow('2026-10-26T09:20:20+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 3);
    await h.c.togglePause();
    h.setNow('2026-10-26T09:20:30+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 3);
    await h.api.workspace.getConfiguration('aShareTurnover').update('stocks.enabled', false);
    h.c.paused = false;
    h.setNow('2026-10-26T09:25:00+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 4);
    assert.equal(h.c.status.visible, true);
    assert.equal(h.values.get('aShareTurnover.stocks.enabled'), false);
  } finally {
    h.c.dispose();
  }
});
test('盘外启动、阶段切换和恢复显示都不会自动请求自选和指数', async () => {
  for (const [stamp, extra] of [
    ['2026-10-26T09:10:00+08:00', {}],
    ['2026-10-26T12:00:00+08:00', {}],
    ['2026-10-26T15:10:00+08:00', {}],
    ['2026-10-24T09:25:00+08:00', {}],
    ['2026-10-01T09:25:00+08:00', {}],
    ['2026-10-26T09:25:00+08:00', { 'aShareTurnover.additionalClosedDates': ['2026-10-26'] }]
  ]) {
    const h = setup(extra);
    try {
      h.setNow(stamp);
      h.c.start();
      h.c.phaseKey = 'previous';
      h.c.setHidden(true);
      h.c.setHidden(false);
      await h.c.tick();
      h.setNow(new Date(new Date(stamp).getTime() + 10000));
      await h.c.tick();
      assert.equal(h.calls(), 0, stamp);
      assert.doesNotMatch(h.c.tree.description, /10秒刷新/);
    } finally {
      h.c.dispose();
    }
  }
});
test('上证指数收盘只核对一次，隔日09:15仅请求自选，09:25再查指数', async () => {
  const index = 'sh000001',
    stock = 'sh600519';
  const batches = [];
  let stamp = '20261026145955';
  const h = setup({ 'aShareTurnover.stocks.symbols': [stock] }, async (symbols) => {
    batches.push(symbols);
    return {
      quotes: new Map(symbols.map((s) => [s, quote(s, '测试', '11.30', '0.89', stamp)])),
      errors: new Map()
    };
  });
  try {
    for (const [time, count] of [
      ['2026-10-26T14:59:55+08:00', 1],
      ['2026-10-26T15:00:00+08:00', 1],
      ['2026-10-26T15:01:00+08:00', 2],
      ['2026-10-26T15:01:20+08:00', 2],
      ['2026-10-27T00:00:00+08:00', 2],
      ['2026-10-27T09:00:00+08:00', 2],
      ['2026-10-27T09:15:00+08:00', 3],
      ['2026-10-27T09:24:59+08:00', 4],
      ['2026-10-27T09:25:00+08:00', 5]
    ]) {
      stamp = time.slice(0, 19).replace(/\D/g, '');
      h.setNow(time);
      await h.c.tick();
      assert.equal(batches.length, count, time);
      if (count === 3 || count === 4) {
        assert.deepEqual(batches.at(-1), [stock]);
        assert.equal(h.store.get('stockQuotes').find((q) => q.symbol === index).timestamp, '20261026150100');
        assert.equal(h.c.stale(index), true);
      }
    }
    assert.deepEqual(batches.at(-1), [index, stock]);
    h.setNow('2026-10-27T19:30:00+08:00');
    await h.c.refresh(true);
    assert.equal(batches.length, 6);
  } finally {
    h.c.dispose();
  }
});
test('09:25到达时若集合竞价请求仍在进行，完成后立即补上指数', async () => {
  const index = 'sh000001';
  const stock = 'sh600519';
  const batches = [];
  let finishAuction;
  const result = { quotes: new Map(), errors: new Map() };
  const h = setup({ 'aShareTurnover.stocks.symbols': [stock] }, async (symbols) => {
    batches.push(symbols);
    return batches.length === 1
      ? new Promise((resolve) => {
          finishAuction = resolve;
        })
      : result;
  });
  try {
    h.setNow('2026-10-26T09:24:59+08:00');
    const auction = h.c.tick();
    h.setNow('2026-10-26T09:25:00+08:00');
    const opening = h.c.tick();
    assert.deepEqual(batches, [[stock]]);
    finishAuction(result);
    await Promise.all([auction, opening]);
    assert.deepEqual(batches, [[stock], [index, stock]]);
  } finally {
    h.c.dispose();
  }
});
test('午休不轮询；请求失败保留缓存且不会当作实时', async () => {
  let fail = false;
  const h = setup({}, async (symbols) => {
    if (fail) throw new Error('断网');
    return { quotes: new Map(symbols.map((s) => [s, quote(s)])), errors: new Map() };
  });
  try {
    await h.c.refresh();
    fail = true;
    await h.c.refresh();
    assert.match(h.c.status.text, /未更新/);
    assert.ok(h.c.quotes.get('sh000001'));
    h.c.phaseKey = '2026-10-26lunch';
    h.setNow('2026-10-26T12:00:00+08:00');
    await h.c.tick();
    assert.equal(h.calls(), 2);
  } finally {
    h.c.dispose();
  }
});
test('进行中的请求合并，暂停会取消，迟到结果不能覆盖', async () => {
  let resolve, signal;
  const h = setup({}, async (symbols, s) => {
    signal = s;
    return new Promise((r) => {
      resolve = r;
    });
  });
  try {
    const first = h.c.refresh();
    assert.equal(h.c.refresh(), first);
    await h.c.togglePause();
    assert.equal(signal.aborted, true);
    resolve({ quotes: new Map([['sh000001', quote('sh000001')]]), errors: new Map() });
    await first;
    assert.equal(h.c.quotes.size, 0);
  } finally {
    h.c.dispose();
  }
});
test('旧总开关为 false 时仍显示各市场自选和状态栏，不改写旧设置或成交额设置', async () => {
  const h = setup({
    'aShareTurnover.stocks.enabled': false,
    'aShareTurnover.stocks.symbols': ['600519'],
    'aShareTurnover.stocks.hkSymbols': ['hk00700'],
    'aShareTurnover.stocks.usSymbols': ['usAAPL'],
    'aShareTurnover.stocks.hkStatusBarMode': 'fixed',
    'aShareTurnover.stocks.usStatusBarMode': 'fixed'
  });
  try {
    await h.c.refresh();
    await h.api.workspace.getConfiguration('aShareTurnover').update('stocks.enabled', false);
    assert.equal(h.c.status.visible, true);
    assert.equal(h.c.overseas.statusItems.hk.visible, true);
    assert.equal(h.c.overseas.statusItems.us.visible, true);
    assert.equal(h.c.getChildren().length, 3);
    assert.equal(h.c.getChildren(h.c.group)[0].symbol, 'sh600519');
    assert.equal(h.c.getChildren(h.c.overseas.groups.hk)[0].symbol, 'hk00700');
    assert.equal(h.c.getChildren(h.c.overseas.groups.us)[0].symbol, 'usAAPL');
    assert.equal(h.values.get('aShareTurnover.stocks.enabled'), false);
    assert.equal(h.values.get('aShareTurnover.enabled'), undefined);
  } finally {
    h.c.dispose();
  }
});

test('添加代码后立刻刷新会等待已取消的启动请求，最终获取新自选的行情', async () => {
  let release,
    calls = 0;
  const h = setup({}, async (symbols) => {
    calls++;
    if (calls === 1)
      await new Promise((r) => {
        release = r;
      });
    return { quotes: new Map(symbols.map((s) => [s, quote(s)])), errors: new Map() };
  });
  try {
    const startup = h.c.refresh();
    await h.c.add('600519');
    const manual = h.c.refresh();
    release();
    await startup;
    await manual;
    assert.ok(h.c.quotes.has('sh600519'));
    assert.equal(calls, 2);
  } finally {
    h.c.dispose();
  }
});
test('标题加号统一搜索港美名称并加入各自分组，已有标记和上下文正确', async () => {
  const h = setup();
  h.c.paused = true;
  h.c.search = {
    searchAll: async (query) =>
      query === '腾讯'
        ? [
            { market: 'a', symbol: 'sh000847', name: '腾讯济安', pinyin: 'txja' },
            { market: 'hk', symbol: 'hk00700', name: '腾讯控股', pinyin: 'txkg' }
          ]
        : [{ market: 'us', symbol: 'usAAPL', name: '苹果', pinyin: 'pg' }]
  };
  try {
    const first = h.c.add(h.c.overseas.groups.us);
    let picker = h.pickers.at(-1);
    assert.equal(picker.title, '搜索并添加自选股');
    picker.change('腾讯');
    await new Promise((r) => setTimeout(r, 330));
    assert.match(picker.items[1].description, /港股.*hk00700/);
    picker.selectedItems = [picker.items[1]];
    picker.accept();
    await first;
    assert.deepEqual(h.c.overseas.symbols.hk, ['hk00700']);
    assert.deepEqual(h.c.config.symbols, []);
    const second = h.c.add();
    picker = h.pickers.at(-1);
    picker.change('苹果');
    await new Promise((r) => setTimeout(r, 330));
    assert.match(picker.items[0].description, /美股.*usAAPL/);
    picker.accept();
    await second;
    assert.deepEqual(h.c.overseas.symbols.us, ['usAAPL']);
    const third = h.c.add();
    picker = h.pickers.at(-1);
    picker.change('腾讯');
    await new Promise((r) => setTimeout(r, 330));
    assert.match(picker.items[1].detail, /已在自选/);
    picker.hide();
    await third;
  } finally {
    h.c.dispose();
  }
});
test('统一入口支持港股代码及美股代码直加，失败时不会误写入A股', async () => {
  const h = setup();
  h.c.paused = true;
  try {
    let pending = h.c.add();
    let picker = h.pickers.at(-1);
    picker.change('00700');
    assert.match(picker.items[0].description, /港股/);
    picker.accept();
    await pending;
    assert.deepEqual(h.c.overseas.symbols.hk, ['hk00700']);
    pending = h.c.add();
    picker = h.pickers.at(-1);
    picker.change('AAPL');
    assert.match(picker.items[0].description, /美股/);
    picker.accept();
    await pending;
    assert.deepEqual(h.c.overseas.symbols.us, ['usAAPL']);
    assert.deepEqual(h.c.config.symbols, []);
  } finally {
    h.c.dispose();
  }
});
