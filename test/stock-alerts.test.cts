'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');
function setup(mode = 'whenVisible') {
  const h = harness({ 'aShareTurnover.stockAlerts.mode': mode }),
    { StockAlerts } = h.load('../dist/features/watchlist/alerts.js');
  const notices = [];
  h.api.window.showWarningMessage = (text) => {
    notices.push(text);
    return Promise.resolve();
  };
  let now = new Date('2026-11-04T10:30:00+08:00'),
    calls = 0;
  const q = { symbol: 'sh600105', name: '测试股', percent: 7.1, date: '2026-11-04', timestamp: '20261104103000' };
  const stocks = {
    config: { symbols: ['sh600105'], closedDates: [] },
    paused: false,
    quotes: new Map([[q.symbol, q]]),
    stale: () => false,
    provider: {
      load: async () => {
        calls++;
        return { quotes: new Map([[q.symbol, q]]), errors: new Map() };
      }
    },
    overseas: { symbols: { hk: ['hk00700'], us: [] }, quotes: new Map(), stale: () => false, request: async () => '' }
  };
  const c = new StockAlerts(h.context, stocks, { now: () => now });
  return {
    h,
    c,
    notices,
    stocks,
    q,
    setNow: (date) => {
      now = new Date(date);
    },
    calls: () => calls,
    StockAlerts
  };
}

function limitQuote(price, seconds = 0, extra = {}) {
  const local = new Date(Date.parse('2026-11-04T10:30:00+08:00') + (seconds + 8 * 3600) * 1000).toISOString();
  return {
    symbol: 'sh600105',
    name: '测试股',
    price,
    priceText: price.toFixed(2),
    previousClose: 10,
    percent: (price / 10 - 1) * 100,
    high: 11,
    low: 9,
    limitUp: 11,
    limitDown: 9,
    date: local.slice(0, 10),
    timestamp: local.slice(0, 19).replace(/[-:T]/g, ''),
    ...extra
  };
}
function pushLimit(s, price, seconds = 0, extra = {}) {
  s.setNow(new Date(Date.parse('2026-11-04T10:30:00+08:00') + seconds * 1000));
  s.c.check([limitQuote(price, seconds, extra)], 'a');
}

test('美股夜盘不改变原有7%提醒：夜盘不提醒，常规盘仍可提醒', async () => {
  const s = setup('always');
  let calls = 0;
  s.stocks.config.symbols = [];
  s.stocks.overseas.symbols.hk = [];
  s.stocks.overseas.symbols.us = ['usAAPL'];
  s.stocks.overseas.request = async () => {
    calls++;
    return '';
  };
  try {
    s.setNow('2026-12-07T02:10:00Z'); // 周日 21:10 美东时间，属于周一夜盘
    s.c.check([{ symbol: 'usAAPL', name: '苹果', percent: 8, date: '2026-12-06', timestamp: '20261206211000' }], 'us');
    assert.equal(s.notices.length, 0);
    s.c.setHidden(true);
    await s.c.tick();
    assert.equal(calls, 0);

    s.c.setHidden(false);
    s.setNow('2026-12-07T14:35:00Z'); // 周一 09:35 美东时间
    s.c.check([{ symbol: 'usAAPL', name: '苹果', percent: 8, date: '2026-12-07', timestamp: '20261207093500' }], 'us');
    assert.equal(s.notices.length, 1);
    assert.match(s.notices[0], /苹果.*上涨/);
  } finally {
    s.c.dispose();
  }
});

test('涨跌停与7%同次合并，四类事件分别每日去重，重启不回放炸板', async () => {
  const s = setup();
  try {
    await s.h.api.workspace.getConfiguration('aShareTurnover').update('stockAlerts.rapid.enabled', false);
    pushLimit(s, 11);
    assert.equal(s.notices.length, 1);
    assert.match(s.notices[0], /涨停.*11.00 元/);
    assert.doesNotMatch(s.notices[0], /上涨/);
    pushLimit(s, 11, 10);
    assert.equal(s.notices.length, 1);
    pushLimit(s, 10.99, 20);
    assert.match(s.notices[1], /涨停炸板/);
    pushLimit(s, 9, 30);
    assert.match(s.notices[2], /跌停/);
    pushLimit(s, 9.01, 40);
    assert.match(s.notices[3], /跌停炸板/);
    pushLimit(s, 11, 50);
    pushLimit(s, 10, 60);
    pushLimit(s, 9, 70);
    pushLimit(s, 10, 80);
    assert.equal(s.notices.length, 4);
    await s.c.write;
    const other = new s.StockAlerts(s.h.context, s.stocks, { now: () => new Date('2026-11-04T10:32:00+08:00') });
    other.check([limitQuote(10, 120)], 'a');
    other.check([limitQuote(11, 120)], 'a');
    assert.equal(s.notices.length, 4);
    other.dispose();
    pushLimit(s, 11, 86400);
    assert.equal(s.notices.length, 5);
    assert.match(s.notices[4], /涨停/);
  } finally {
    s.c.dispose();
  }
});

test('关闭极速提醒时涨跌停开关和三种模式仍生效，隐藏或暂停后不跨中断报炸板', async () => {
  const s = setup();
  try {
    await s.h.api.workspace.getConfiguration('aShareTurnover').update('stockAlerts.rapid.enabled', false);
    await s.h.api.workspace.getConfiguration('aShareTurnover').update('stockAlerts.limitEvents', false);
    pushLimit(s, 11);
    assert.match(s.notices[0], /上涨/);
    assert.doesNotMatch(s.notices[0], /涨停/);
    await s.h.api.workspace.getConfiguration('aShareTurnover').update('stockAlerts.limitEvents', true);
    pushLimit(s, 11, 10);
    assert.match(s.notices[1], /涨停/);
    s.c.setHidden(true);
    pushLimit(s, 10, 20);
    s.c.setHidden(false);
    pushLimit(s, 10, 30);
    assert.equal(s.notices.length, 2);
    pushLimit(s, 11, 40);
    s.stocks.paused = true;
    await s.c.tick();
    s.stocks.paused = false;
    pushLimit(s, 10, 50);
    assert.equal(s.notices.length, 2);
    s.c.check([limitQuote(11, 50, { symbol: 'hk00700' })], 'hk');
    assert.match(s.notices.at(-1), /上涨/);
    assert.doesNotMatch(s.notices.at(-1), /涨停/);
    await s.h.api.workspace.getConfiguration('aShareTurnover').update('stockAlerts.mode', 'never');
    pushLimit(s, 9, 60);
    assert.equal(s.notices.length, 3);
  } finally {
    s.c.dispose();
  }
});

test('极速异动滚动比较，等于5不触发，未满一分钟可攀升并立即反向下跌', () => {
  const s = setup();
  try {
    pushLimit(s, 9.9);
    pushLimit(s, 9.7, 10);
    pushLimit(s, 10.2, 20);
    assert.deepEqual(s.notices, []);
    pushLimit(s, 10.25, 30);
    assert.match(s.notices[0], /急速攀升.*20 秒内上升 5\.50 个百分点.*-3\.00% → \+2\.50%.*10\.25 元/);
    pushLimit(s, 10.25, 30);
    pushLimit(s, 10.3, 40);
    pushLimit(s, 9.7, 50);
    assert.equal(s.notices.length, 2);
    assert.match(s.notices[1], /急速下跌.*10 秒内下降 6\.00 个百分点.*\+3\.00% → -3\.00%/);
    pushLimit(s, 10.3, 60);
    assert.equal(s.notices.length, 2);
  } finally {
    s.c.dispose();
  }
});

test('按报价时间含60秒端点，超过一秒即移除旧低点，忽略重复与倒序时间', () => {
  const s = setup();
  try {
    pushLimit(s, 9.7);
    pushLimit(s, 9.9, 10);
    pushLimit(s, 10, 30);
    pushLimit(s, 10.6, 30);
    s.c.check([limitQuote(10.65, 29)], 'a');
    pushLimit(s, 10.3, 61);
    assert.equal(s.notices.length, 0);
    pushLimit(s, 10.41, 70);
    assert.equal(s.notices.length, 1);
    assert.match(s.notices[0], /60 秒内上升 5\.10/);
  } finally {
    s.c.dispose();
  }
});

test('个股价格和涨跌幅提醒按规则触发并按交易日去重', async () => {
  const s = setup('always');
  try {
    // The command UI stores this shape in globalState. Injecting it here keeps the
    // test focused on the monitoring path and avoids coupling to QuickPick details.
    s.c.rules = { sh600105: { upper: 10.5, lower: 9, rise: 5, fall: 6 } };
    pushLimit(s, 10.6);
    assert.equal(s.notices.length, 1);
    assert.match(s.notices[0], /到价达到上限 10\.5/);
    assert.match(s.notices[0], /日涨幅达到 5%/);
    pushLimit(s, 10.7, 10);
    assert.equal(s.notices.length, 1);
    // A fresh quote on the next trading date is eligible again.
    s.setNow('2026-11-05T10:30:00+08:00');
    s.c.check([{ ...limitQuote(9, 0), date: '2026-11-05', timestamp: '20261105103000' }], 'a');
    assert.equal(s.notices.length, 2);
    assert.match(s.notices[1], /到价达到下限 9/);
    assert.match(s.notices[1], /日跌幅达到 6%/);
  } finally {
    s.c.dispose();
  }
});

test('冷却按股票及方向隔离，冷却中越线不补发，再次回落后可发新一轮', async () => {
  const s = setup();
  try {
    s.stocks.config.symbols.push('sh600519');
    pushLimit(s, 10);
    pushLimit(s, 10.6, 10);
    pushLimit(s, 10, 20, { symbol: 'sh600519' });
    pushLimit(s, 10.6, 30, { symbol: 'sh600519' });
    assert.equal(s.notices.length, 2);
    assert.match(s.notices[1], /sh600519.*急速攀升/);
    pushLimit(s, 10, 280);
    pushLimit(s, 10.6, 300);
    pushLimit(s, 10.65, 310);
    assert.equal(s.notices.length, 2);
    pushLimit(s, 10.25, 320);
    pushLimit(s, 10.6, 330);
    assert.equal(s.notices.length, 3);
    assert.match(s.notices[2], /急速攀升/);
    await s.c.write;
    s.c.dispose();
    let time = Date.parse('2026-11-04T10:35:40+08:00');
    const restored = new s.StockAlerts(s.h.context, s.stocks, { now: () => new Date(time) });
    try {
      restored.check([limitQuote(10, 340)], 'a');
      time += 10000;
      restored.check([limitQuote(10.6, 350)], 'a');
      assert.equal(s.notices.length, 3);
    } finally {
      restored.dispose();
    }
  } finally {
    s.c.dispose();
  }
});

test('极速提醒与日涨幅、涨停、炸板同一笔合并，原有事件仍按日去重', () => {
  const s = setup();
  try {
    pushLimit(s, 10);
    pushLimit(s, 11, 10);
    assert.equal(s.notices.length, 1);
    assert.match(s.notices[0], /急速攀升、涨停/);
    pushLimit(s, 10, 20);
    assert.equal(s.notices.length, 2);
    assert.match(s.notices[1], /急速下跌、涨停炸板/);
    pushLimit(s, 11, 30);
    assert.equal(s.notices.length, 2);
    s.stocks.config.symbols.push('sh600519');
    pushLimit(s, 10, 40, { symbol: 'sh600519' });
    pushLimit(s, 10.8, 50, { symbol: 'sh600519' });
    assert.match(s.notices[2], /急速攀升、涨幅超过7%/);
    assert.equal(s.notices.length, 3);
  } finally {
    s.c.dispose();
  }
});

test('极速设置立即生效，监测窗口、阈值、冷却均可调整，关掉后旧规则保留', async () => {
  const s = setup();
  const settings = s.h.api.workspace.getConfiguration('aShareTurnover');
  try {
    await settings.update('stockAlerts.rapid.windowSeconds', 20);
    await settings.update('stockAlerts.rapid.points', 2.5);
    await settings.update('stockAlerts.rapid.cooldownMinutes', 1);
    pushLimit(s, 10);
    pushLimit(s, 10.3, 21);
    pushLimit(s, 10.55, 31);
    assert.equal(s.notices.length, 0);
    pushLimit(s, 10.56, 41);
    assert.match(s.notices[0], /20 秒内上升 2\.60/);
    pushLimit(s, 10.2, 91);
    pushLimit(s, 10.5, 101);
    assert.equal(s.notices.length, 2);
    await settings.update('stockAlerts.rapid.enabled', false);
    pushLimit(s, 9.9, 111);
    pushLimit(s, 10.9, 121);
    assert.equal(s.notices.length, 3);
    assert.match(s.notices[2], /上涨/);
    assert.doesNotMatch(s.notices[2], /急速/);
  } finally {
    s.c.dispose();
  }
});

test('同一报价反复检查不延长窗口，A 股指数、ETF 和非股票不触发极速异动', async () => {
  const s = setup();
  try {
    s.stocks.config.symbols = ['sh000001', 'sh510300', 'sz159915', 'sh600519', s.q.symbol];
    for (const second of [0, 10]) {
      for (const symbol of s.stocks.config.symbols) {
        const securityType = symbol === 'sh600519' ? 'FUND' : '';
        s.stocks.quotes.set(symbol, limitQuote(second ? 10.6 : 10, second, { symbol, securityType }));
      }
      s.setNow(Date.parse('2026-11-04T10:30:00+08:00') + second * 1000);
      await s.c.tick();
      await s.c.tick();
    }
    assert.equal(s.notices.length, 1);
    assert.match(s.notices[0], /急速攀升/);
    assert.ok(s.notices[0].includes(s.q.symbol));
    assert.doesNotMatch(s.notices[0], /sh000001|sh510300|sz159915|sh600519/);
    assert.equal(s.calls(), 0);
  } finally {
    s.c.dispose();
  }
});

test('常规时段以外、缓存、未来、超时及昨收变化均不拼接急速提醒', () => {
  const s = setup();
  const push = (time, price, extra = {}) => {
    s.setNow('2026-11-04T' + time + '+08:00');
    s.c.check([limitQuote(price, 0, { timestamp: '20261104' + time.replaceAll(':', ''), ...extra })], 'a');
  };
  try {
    push('09:24:50', 10);
    push('09:25:10', 10.6);
    push('09:29:55', 10);
    push('09:30:05', 10.6);
    push('09:30:15', 10, { cached: true });
    push('09:30:25', 10);
    push('09:30:35', 10.6, { timestamp: '20261104093040' });
    push('09:30:45', 10.6);
    push('09:30:55', 10, { previousClose: 10.2 });
    push('09:31:05', 10.6, { timestamp: '20261104093030' });
    push('09:31:15', 10.6, { previousClose: 10.2 });
    push('11:29:50', 10);
    push('13:00:01', 10.6);
    push('14:56:55', 10);
    push('14:57:05', 10.6);
    push('15:00:00', 10);
    assert.equal(s.notices.length, 0);
  } finally {
    s.c.dispose();
  }
});

test('静默、暂停、移出自选及行情失败后重新采样，恢复时不会跨中断报警', async () => {
  for (const mode of ['hidden', 'paused', 'removed', 'failed']) {
    const s = setup();
    try {
      const settings = s.h.api.workspace.getConfiguration('aShareTurnover');
      pushLimit(s, 10);
      if (mode === 'hidden') {
        s.c.setHidden(true);
        s.c.setHidden(false);
      } else if (mode === 'paused') {
        s.stocks.paused = true;
        await s.c.tick();
        s.stocks.paused = false;
      } else if (mode === 'removed') {
        await settings.update('stocks.symbols', []);
        await settings.update('stocks.symbols', [s.q.symbol]);
      } else {
        s.stocks.stale = () => true;
        await s.c.tick();
        s.stocks.stale = () => false;
      }
      pushLimit(s, 10.6, 10);
      assert.equal(s.notices.length, 0, mode);
      pushLimit(s, 10, 20);
      assert.match(s.notices[0], /急速下跌/, mode);
    } finally {
      s.c.dispose();
    }
  }
});

test('港美股用当地常规时间和报价内的证券类型，排除基金和扩展时段，仅弹窗不高亮', async () => {
  for (const [market, symbol, code, fund, fundCode, type, field, zone, currency] of [
    ['hk', 'hk00700', '00700', 'hk02800', '02800', 'GP-FUND', 63, '+08:00', '港元'],
    ['us', 'usAAPL', 'AAPL.OQ', 'usQQQ', 'QQQ.OQ', 'GP-ETF', 56, '-05:00', '美元']
  ]) {
    const s = setup();
    try {
      const { parseOverseasQuotes } = s.h.load('../dist/features/watchlist/overseas/controller.js');
      s.stocks.config.symbols = [];
      s.stocks.overseas.symbols[market] = [symbol, fund];
      const marked = [];
      s.stocks.activity = { record: (q) => marked.push(q.symbol) };
      const push = async (time, percent) => {
        s.setNow('2026-11-04T' + time + zone);
        const text = [
          [symbol, code, 'GP'],
          [fund, fundCode, type]
        ]
          .map(([id, c, t]) => {
            const row = Array(78).fill('');
            row[1] = '测试';
            row[2] = c;
            row[3] = (100 + percent).toFixed(3);
            row[4] = '100';
            row[6] = '1000';
            row[30] = '2026-11-04 ' + time;
            row[31] = row[32] = String(percent);
            row[field] = t;
            return `v_${id}="${row.join('~')}";`;
          })
          .join('\n');
        s.stocks.overseas.quotes = parseOverseasQuotes(text, market, [symbol, fund]).quotes;
        await s.c.tick();
      };
      await push('09:29:50', -3);
      await push('09:30:01', 3);
      assert.equal(s.notices.length, 0);
      await push('09:30:21', -3);
      assert.equal(s.notices.length, 1);
      assert.match(s.notices[0], /急速下跌.*20 秒内下降 6\.00/);
      assert.ok(s.notices[0].includes(symbol) && s.notices[0].includes('97.000 ' + currency));
      assert.ok(!s.notices[0].includes(fund));
      assert.deepEqual(marked, []);
      await push('15:59:50', -3);
      await push('16:00:10', 3);
      assert.equal(s.notices.length, 1);
    } finally {
      s.c.dispose();
    }
  }
});

test('老板键下一直提醒复用十秒请求，设置变化不提早查询，失败后不补发', async () => {
  const s = setup('always');
  s.stocks.overseas.symbols.hk = [];
  let calls = 0;
  s.stocks.provider.load = async () => {
    calls++;
    if (calls === 2) throw new Error('断网');
    const quote = limitQuote(calls === 3 ? 10.6 : 10, (calls - 1) * 10);
    return { quotes: new Map([[quote.symbol, quote]]), errors: new Map() };
  };
  try {
    s.c.setHidden(true);
    for (let second = 0; second <= 30; second++) {
      s.setNow(Date.parse('2026-11-04T10:30:00+08:00') + second * 1000);
      if (second === 1)
        await s.h.api.workspace.getConfiguration('aShareTurnover').update('stockAlerts.rapid.points', 4);
      await s.c.tick();
    }
    assert.equal(calls, 4);
    assert.equal(s.notices.length, 1);
    assert.match(s.notices[0], /急速下跌/);
  } finally {
    s.c.dispose();
  }
});

test('失败缓存和盘前报价不触发或续接开板，低于7%的限价事件也独立通知', async () => {
  const s = setup();
  try {
    pushLimit(s, 11, 0, { cached: true });
    assert.equal(s.notices.length, 0);
    pushLimit(s, 10.5, 10, { limitUp: 10.5, limitDown: 9.5, high: 10.5, low: 9.5 });
    assert.match(s.notices[0], /涨停/);
    s.stocks.stale = () => true;
    await s.c.tick();
    s.stocks.stale = () => false;
    pushLimit(s, 10, 20, { limitUp: 10.5, limitDown: 9.5, high: 10.5, low: 9.5 });
    assert.equal(s.notices.length, 1);
    s.setNow('2026-11-05T09:25:00+08:00');
    s.c.check(
      [
        limitQuote(10.5, 0, {
          date: '2026-11-05',
          timestamp: '20261105092500',
          limitUp: 10.5,
          limitDown: 9.5,
          high: 10.5,
          low: 9.5
        })
      ],
      'a'
    );
    assert.equal(s.notices.length, 1);
  } finally {
    s.c.dispose();
  }
});

test('一直提醒模式在老板键下继续检测涨跌停转移，源错误后不补发开板', async () => {
  const s = setup('always');
  let current = limitQuote(11),
    failed = false;
  s.stocks.provider.load = async () => ({
    quotes: new Map([[current.symbol, current]]),
    errors: new Map(failed ? [[current.symbol, '断网']] : [])
  });
  try {
    s.c.setHidden(true);
    await s.c.tick();
    current = limitQuote(10.99, 10);
    s.setNow('2026-11-04T10:30:10+08:00');
    await s.c.tick();
    assert.match(s.notices[1], /涨停炸板/);
    current = limitQuote(9, 20);
    s.setNow('2026-11-04T10:30:20+08:00');
    await s.c.tick();
    failed = true;
    s.setNow('2026-11-04T10:30:30+08:00');
    await s.c.tick();
    failed = false;
    current = limitQuote(9.01, 40);
    s.setNow('2026-11-04T10:30:40+08:00');
    await s.c.tick();
    assert.equal(s.notices.length, 3);
  } finally {
    s.c.dispose();
  }
});

test('调整轮播、颜色和分组等展示设置不重置炸板跟踪或提前发起后台查询', async () => {
  const s = setup('always');
  let current = limitQuote(11),
    calls = 0;
  s.stocks.overseas.symbols.hk = [];
  s.stocks.provider.load = async () => {
    calls++;
    return { quotes: new Map([[current.symbol, current]]), errors: new Map() };
  };
  try {
    const settings = s.h.api.workspace.getConfiguration('aShareTurnover');
    s.stocks.config.symbols = ['sh600105', 'sh600519'];
    await settings.update('stocks.symbols', [...s.stocks.config.symbols]);
    s.c.setHidden(true);
    await s.c.tick();
    assert.equal(calls, 1);
    assert.match(s.notices[0], /涨停/);
    for (const [key, value] of [
      ['stocks.enabled', false],
      ['stocks.symbols', ['sh600519', 'sh600105']],
      ['stocks.colorMode', 'custom'],
      ['stocks.upColor', '#f14c4c'],
      ['stocks.downColor', '#388a34'],
      ['stocks.sortBy', 'percentDesc'],
      ['stocks.trendDisplay', 'off'],
      ['stocks.volumeComparison', false],
      ['stocks.groups', []],
      ['stocks.hkGroups', []],
      ['stocks.usGroups', []],
      ['stocks.statusBarSymbol', 'sh600105'],
      ['stocks.statusBarRotation', 'all'],
      ['stocks.statusBarRotationGroup', 'ungrouped'],
      ['stocks.statusBarRotationIntervalSeconds', 1],
      ['stocks.hkStatusBarMode', 'all'],
      ['stocks.hkStatusBarSymbol', 'hk00700'],
      ['stocks.hkStatusBarGroup', 'ungrouped'],
      ['stocks.hkStatusBarIntervalSeconds', 1],
      ['stocks.usStatusBarMode', 'group'],
      ['stocks.usStatusBarSymbol', 'usAAPL'],
      ['stocks.usStatusBarGroup', 'ungrouped'],
      ['stocks.usStatusBarIntervalSeconds', 1]
    ])
      await settings.update(key, value);

    s.setNow('2026-11-04T10:30:01+08:00');
    await s.c.tick();
    assert.equal(calls, 1);
    current = limitQuote(10.99, 10);
    s.setNow('2026-11-04T10:30:10+08:00');
    await s.c.tick();
    assert.equal(calls, 2);
    assert.match(s.notices[1], /涨停炸板/);
  } finally {
    s.c.dispose();
  }
});

test('侧栏拖拽只调整自选顺序时，涨停后仍能正确识别炸板', async () => {
  const h = harness({ 'aShareTurnover.stocks.symbols': ['sh600105', 'sh600519'] });
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
  const { StockAlerts } = h.load('../dist/features/watchlist/alerts.js');
  let now = new Date('2026-11-04T10:30:00+08:00'),
    requests = 0;
  const notices = [];
  h.api.window.showWarningMessage = async (message) => {
    notices.push(message);
  };
  const stocks = new WatchlistController(h.context, {
    now: () => now,
    provider: {
      load: async () => {
        requests++;
        return { quotes: new Map(), errors: new Map() };
      }
    }
  });
  const alerts = new StockAlerts(h.context, stocks, { now: () => now });
  try {
    alerts.check([limitQuote(11)], 'a');
    assert.match(notices[0], /涨停/);
    await stocks.grouping.moveNow(['sh600105'], 'ungrouped', 'sh600519');
    assert.deepEqual(stocks.config.symbols, ['sh600519', 'sh600105']);
    now = new Date('2026-11-04T10:30:10+08:00');
    alerts.check([limitQuote(10.99, 10)], 'a');
    assert.match(notices[1], /涨停炸板/);
    assert.equal(requests, 0);
  } finally {
    alerts.dispose();
    stocks.dispose();
  }
});

test('监测配置、休市日期和自选成员变化仍会中断在途提醒请求', async () => {
  for (const [key, value] of [
    ['stockAlerts.mode', 'never'],
    ['stockAlerts.limitEvents', false],
    ['additionalClosedDates', ['2026-11-04']],
    ['stocks.symbols', []],
    ['stocks.hkSymbols', []],
    ['stocks.usSymbols', ['usAAPL']]
  ]) {
    const s = setup('always');
    let finish, requestSignal;
    s.stocks.provider.load = async (_symbols, signal) => {
      requestSignal = signal;
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    try {
      s.c.setHidden(true);
      const pending = s.c.tick();
      assert.equal(requestSignal.aborted, false, key);
      await s.h.api.workspace.getConfiguration('aShareTurnover').update(key, value);
      assert.equal(requestSignal.aborted, true, key);
      finish({ quotes: new Map([[s.q.symbol, s.q]]), errors: new Map() });
      await pending;
      assert.equal(s.notices.length, 0, key);
    } finally {
      s.c.dispose();
    }
  }
});

test('严格超过7%才提醒，当天同方向去重且重启保留；反向和次日可再次提醒', async () => {
  const { h, c, notices, stocks, q, StockAlerts, setNow } = setup();
  try {
    c.check(
      [
        { ...q, percent: 7 },
        { ...q, percent: -7 }
      ],
      'a'
    );
    assert.equal(notices.length, 0);
    await c.tick();
    await c.tick();
    assert.equal(notices.length, 1);
    await c.write;
    const other = new StockAlerts(h.context, stocks, { now: () => new Date('2026-11-04T10:30:00+08:00') });
    other.check([q], 'a');
    assert.equal(notices.length, 1);
    other.dispose();
    c.check([{ ...q, percent: -7.01 }], 'a');
    assert.equal(notices.length, 2);
    setNow('2026-11-05T10:30:00+08:00');
    c.check([{ ...q, date: '2026-11-05', timestamp: '20261105103000' }], 'a');
    assert.equal(notices.length, 3);
  } finally {
    c.dispose();
  }
});
test('旧行情、非自选、休市和暂停不弹窗；默认老板键静默，不消耗当天提醒', async () => {
  const { c, notices, stocks, q, setNow } = setup();
  try {
    c.check(
      [
        { ...q, timestamp: '20261104100000' },
        { ...q, date: '2026-11-03' },
        { ...q, symbol: 'sh000001' }
      ],
      'a'
    );
    assert.equal(notices.length, 0);
    c.setHidden(true);
    await c.tick();
    assert.equal(notices.length, 0);
    c.setHidden(false);
    stocks.paused = true;
    await c.tick();
    assert.equal(notices.length, 0);
    stocks.paused = false;
    setNow('2026-11-04T12:00:00+08:00');
    c.check([q], 'a');
    assert.equal(notices.length, 0);
    setNow('2026-11-04T10:30:00+08:00');
    await c.tick();
    assert.equal(notices.length, 1);
  } finally {
    c.dispose();
  }
});
test('一直提醒在隐藏期间也跳过竞价指数，09:25 不能用盘前的指数报价触发异动', async () => {
  const s = setup('always');
  const index = 'sh000001';
  const batches = [];
  s.stocks.config.symbols = [index, s.q.symbol];
  s.stocks.overseas.symbols.hk = [];
  s.stocks.provider.load = async (symbols) => {
    batches.push(symbols);
    const q = { ...s.q, symbol: index, timestamp: '20261104092440' };
    return { quotes: new Map(symbols.includes(index) ? [[index, q]] : []), errors: new Map() };
  };
  try {
    s.c.setHidden(true);
    s.setNow('2026-11-04T09:24:40+08:00');
    await s.c.tick();
    s.setNow('2026-11-04T09:25:00+08:00');
    await s.c.tick();
    assert.deepEqual(batches, [[s.q.symbol], [index, s.q.symbol]]);
    assert.equal(s.notices.length, 0);
  } finally {
    s.c.dispose();
  }
});
test('一直提醒在老板键下继续获取自选行情，关闭模式停止；港股也可提醒', async () => {
  const { c, h, notices, q, calls } = setup('always');
  try {
    c.setHidden(true);
    await c.tick();
    assert.equal(calls(), 1);
    assert.equal(notices.length, 1);
    await c.tick();
    assert.equal(calls(), 1);
    c.check([{ ...q, symbol: 'hk00700', name: '腾讯' }], 'hk');
    assert.equal(notices.length, 2);
    await h.api.workspace.getConfiguration('aShareTurnover').update('stockAlerts.mode', 'never');
    c.check([{ ...q, percent: -9 }], 'a');
    await c.tick();
    assert.equal(notices.length, 2);
    assert.equal(calls(), 1);
  } finally {
    c.dispose();
  }
});
test('关闭提醒后迟到的后台请求不弹窗；美股使用美东交易日和报价时间', async () => {
  const { c, h, stocks, q, notices, setNow } = setup('always');
  let finish;
  try {
    stocks.provider.load = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    c.setHidden(true);
    const pending = c.tick();
    await h.api.workspace.getConfiguration('aShareTurnover').update('stockAlerts.mode', 'never');
    finish({ quotes: new Map([[q.symbol, q]]), errors: new Map() });
    await pending;
    assert.equal(notices.length, 0);
    await h.api.workspace.getConfiguration('aShareTurnover').update('stockAlerts.mode', 'whenVisible');
    c.setHidden(false);
    stocks.overseas.symbols.us = ['usAAPL'];
    setNow('2026-11-05T00:00:00+08:00');
    c.check([{ ...q, symbol: 'usAAPL', date: '2026-11-04', timestamp: '20261104110000' }], 'us');
    assert.equal(notices.length, 1);
  } finally {
    c.dispose();
  }
});
