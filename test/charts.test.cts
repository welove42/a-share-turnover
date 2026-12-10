'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');
function setup(load) {
  const h = harness();
  let now = new Date('2026-10-26T10:30:00+08:00'),
    calls = 0;
  const { ChartController } = h.load('../dist/features/charts/controller.js');
  const c = new ChartController(h.context, {
    now: () => now,
    provider: {
      load: async (...args) => {
        calls++;
        return load ? load(...args) : { symbol: args[0], mode: args[1], name: '测试股', bars: [{ close: 10 }] };
      }
    }
  });
  return {
    ...h,
    c,
    calls: () => calls,
    setNow: (time) => {
      now = new Date(time);
    },
    mode: (s, mode) => {
      if (!s.ready) c.receive(s, { action: 'ready', token: s.token });
      c.changeMode(s, mode);
      return c.receive(s, { action: 'mode-ready', mode, token: s.token });
    }
  };
}

const historyBar = (time, close = 10) => ({ time, open: close, close, high: close + 1, low: close - 1, volume: 100 });
const historySeries = (bars) => ({ symbol: 'sh601766', mode: 'daily', adjustment: '前复权', bars });

test('除权重置只发送一次，随后仍能继续补载历史', async () => {
  let price = 10;
  const h = setup(() => historySeries([historyBar('2024-01-02', price), historyBar('2024-01-03', price)]));
  h.c.provider.loadEarlier = async () =>
    historySeries([historyBar('2008-08-18', price), historyBar('2024-01-02', price)]);
  try {
    await h.c.open('sh601766');
    const s = h.c.panels.get('sh601766');
    await h.mode(s, 'daily');
    await h.c.loadOlder(s);
    price = 9;
    h.setNow('2026-10-26T10:31:00+08:00');
    await h.c.refresh(s);
    assert.equal(s.data.bars.length, 2);
    assert.equal(s.data.historyReset, undefined);
    assert.equal(s.panel.webview.messages.filter((m) => m.data?.historyReset).length, 1);
    await h.c.loadOlder(s);
    assert.equal(s.data.bars.length, 3);
    assert.equal(s.panel.webview.messages.filter((m) => m.data?.historyReset).length, 1);
  } finally {
    h.c.dispose();
  }
});

test('全部历史按边界翻页，合并重复请求，到头不留锁，刷新不丢旧数据', async () => {
  const h = setup(() => historySeries([historyBar('2024-01-02'), historyBar('2024-01-03')]));
  const cursors = [];
  h.c.provider.loadEarlier = async (_, mode, before) => {
    cursors.push(before);
    return historySeries(before === '2024-01-02' ? [historyBar('2008-08-18'), historyBar(before)] : []);
  };
  try {
    await h.c.open('sh601766');
    const s = h.c.panels.get('sh601766');
    await h.mode(s, 'daily');
    await h.c.receive(s, { action: 'history', all: true, token: 'wrong' });
    assert.equal(cursors.length, 0);
    const task = h.c.loadOlder(s, true);
    assert.equal(h.c.loadOlder(s, true), task);
    await task;
    assert.deepEqual(cursors, ['2024-01-02', '2008-08-18']);
    assert.equal(s.data.bars.length, 3);
    assert.equal(s.data.historyComplete, true);
    assert.equal(s.historyInflight, null);
    await h.c.loadOlder(s, true);
    assert.equal(s.historyInflight, null);
    assert.equal(cursors.length, 2);
    h.setNow('2026-10-26T10:31:00+08:00');
    await h.c.refresh(s);
    assert.equal(s.data.bars[0].time, '2008-08-18');
    assert.equal(s.data.historyComplete, true);
  } finally {
    h.c.dispose();
  }
});

test('历史分页失败保留已加载记录，重试从当前位置继续并按日期补换手率', async () => {
  const h = setup(() => ({ ...historySeries([historyBar('2024-01-02')]), turnoverApplicable: true }));
  let calls = 0;
  h.c.provider.loadEarlier = async (_, mode, before) => {
    if (++calls === 2) throw new Error('网络断开');
    return historySeries(before === '2024-01-02' ? [historyBar('2008-08-18'), historyBar(before)] : []);
  };
  h.c.provider.loadHistoricalTurnover = async () => new Map([['2008-08-18', 4.5]]);
  try {
    await h.c.open('sh601766');
    const s = h.c.panels.get('sh601766');
    await h.mode(s, 'daily');
    await h.c.loadOlder(s, true);
    assert.equal(s.data.bars.length, 2);
    assert.equal(s.data.historyComplete, false);
    assert.equal(s.historyInflight, null);
    await h.c.loadOlder(s, true);
    assert.equal(s.data.historyComplete, true);
    assert.equal(s.data.bars[0].historicalTurnover, 4.5);
  } finally {
    h.c.dispose();
  }
});

test('切换周期取消历史分页，迟到数据不能覆盖新图表', async () => {
  const h = setup((symbol, mode) => ({ ...historySeries([historyBar('2024-01-02')]), symbol, mode }));
  let finish, signal;
  h.c.provider.loadEarlier = (_, mode, before, abort) => {
    signal = abort;
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  try {
    await h.c.open('sh601766');
    const s = h.c.panels.get('sh601766');
    await h.mode(s, 'daily');
    const pending = h.c.loadOlder(s, true);
    await new Promise(setImmediate);
    await h.mode(s, 'weekly');
    assert.equal(signal.aborted, true);
    finish(historySeries([historyBar('2008-08-18')]));
    await pending;
    assert.equal(s.data.mode, 'weekly');
    assert.equal(s.data.bars.length, 1);
    assert.equal(s.historyInflight, null);
  } finally {
    h.c.dispose();
  }
});

test('ETF 参考数据异步补查不阻塞图表，切股后旧结果不能回写', async () => {
  const h = setup((symbol, mode) => ({ symbol, mode, name: 'ETF', bars: [{ close: 1 }], etfEligible: true }));
  let resolveQuote, aborted;
  h.c.quoteProvider = {
    load: (_, signal) => {
      aborted = signal;
      return new Promise((resolve) => {
        resolveQuote = resolve;
      });
    }
  };
  try {
    await h.c.open('sh510300');
    const s = h.c.panels.get('sh510300'),
      pending = h.mode(s, 'intraday');
    await new Promise(setImmediate);
    assert.equal(s.data.etfStatus, 'loading');
    assert.equal(s.data.bars[0].close, 1);
    const etf = { symbol: 'sh510300', price: 1.1, iopv: 1, premiumRate: 10 };
    resolveQuote({ quotes: new Map([['sh510300', { etf }]]) });
    await pending;
    assert.equal(s.data.etfStatus, 'ready');
    assert.equal(s.data.etf.premiumRate, 10);
    h.setNow('2026-10-26T10:31:00+08:00');
    const old = h.c.refresh(s);
    await new Promise(setImmediate);
    const done = resolveQuote;
    await h.c.open('sh600519');
    assert.equal(aborted.aborted, true);
    done({ quotes: new Map([['sh510300', { etf }]]) });
    await old;
    assert.equal(s.data, null);
    assert.equal(s.symbol, 'sh600519');
  } finally {
    h.c.dispose();
  }
});

test('完整 ETF 报价不增加网络请求，补查失败或确认非 ETF 不伪造数据', async () => {
  const h = setup((symbol, mode) => ({
    symbol,
    mode,
    bars: [{ close: 1 }],
    etfEligible: true,
    etf: { symbol, price: 1, iopv: 1, premiumRate: 0 }
  }));
  let calls = 0;
  h.c.quoteProvider = {
    load: async () => {
      calls++;
      throw new Error('网络断开');
    }
  };
  try {
    await h.c.open('sh510300');
    const s = h.c.panels.get('sh510300');
    await h.mode(s, 'intraday');
    assert.equal(s.data.etfStatus, 'ready');
    assert.equal(calls, 0);
    h.c.provider.load = async (symbol, mode) => ({ symbol, mode, bars: [{ close: 2 }], etfEligible: true });
    h.setNow('2026-10-26T10:31:00+08:00');
    await h.c.refresh(s);
    assert.equal(s.data.etfStatus, 'error');
    assert.equal(s.data.bars[0].close, 2);
    h.c.quoteProvider.load = async () => ({ quotes: new Map([['sh510300', {}]]) });
    h.setNow('2026-10-26T10:32:00+08:00');
    await h.c.refresh(s);
    assert.equal(s.data.etfStatus, 'unavailable');
  } finally {
    h.c.dispose();
  }
});

test('历史换手率异步按日期对齐，切股后的旧结果不能覆盖新图表', async () => {
  const h = setup((symbol, mode) => ({
    symbol,
    mode,
    name: '测试股',
    bars: [
      { time: '2026-10-29', close: 10 },
      { time: '2026-10-30', close: 11 }
    ],
    turnoverApplicable: true,
    turnoverRate: 2
  }));
  let finish;
  h.c.provider.loadHistoricalTurnover = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  try {
    await h.c.open('600519');
    const s = h.c.panels.get('sh600519'),
      pending = h.mode(s, 'daily');
    await new Promise(setImmediate);
    assert.equal(s.data.bars[0].historicalTurnover, undefined);
    finish(new Map([['2026-10-29', 3.7]]));
    await pending;
    assert.equal(s.data.bars[0].historicalTurnover, 3.7);
    assert.equal(s.data.bars[1].historicalTurnover, null);
    h.setNow('2026-10-26T10:30:12+08:00');
    const old = h.c.refresh(s);
    await new Promise(setImmediate);
    const done = finish;
    await h.c.open('000001');
    done(new Map([['2026-10-29', 9]]));
    await old;
    assert.equal(s.symbol, 'sz000001');
    assert.equal(s.data, null);
  } finally {
    h.c.dispose();
  }
});

test('历史换手率失败可见且刷新可重试，图表价格不受影响', async () => {
  const h = setup((symbol, mode) => ({
    symbol,
    mode,
    name: '测试股',
    bars: [{ time: '2026-10-16', close: 10 }],
    turnoverApplicable: true,
    turnoverRate: 2
  }));
  let calls = [];
  h.c.provider.loadHistoricalTurnover = async (symbol, mode, signal, options) => {
    calls.push(options);
    if (calls.length === 1) throw new Error('东方财富断开');
    const m = new Map([['2026-10-16', 2.6]]);
    m.source = '搜狐财经';
    return m;
  };
  try {
    await h.c.open('600519');
    const s = h.c.panels.get('sh600519');
    await h.mode(s, 'daily');
    assert.equal(s.data.historicalStatus, 'error');
    assert.match(s.data.historicalError, /东方财富断开/);
    assert.equal(s.data.bars[0].close, 10);
    h.setNow('2026-10-26T10:30:03+08:00');
    await h.c.refresh(s, true);
    assert.equal(calls[1].force, true);
    assert.equal(s.data.historicalStatus, 'ready');
    assert.equal(s.data.historicalSource, '搜狐财经');
    assert.equal(s.data.bars[0].historicalTurnover, 2.6);
  } finally {
    h.c.dispose();
  }
});

test('图表立即显示，缺少最新换手率时独立获取报价并补充来源时间', async () => {
  let resolveQuote;
  const h = setup((symbol, mode) => ({
    symbol,
    mode,
    name: '测试股',
    bars: [{ close: 10 }],
    turnoverApplicable: true,
    turnoverRate: null
  }));
  h.c.quoteProvider = {
    load: (symbols, signal) =>
      new Promise((resolve) => {
        resolveQuote = { symbols, signal, resolve };
      })
  };
  try {
    await h.c.open('600519');
    const s = h.c.panels.get('sh600519'),
      pending = h.mode(s, 'intraday');
    await new Promise(setImmediate);
    assert.equal(s.panel.webview.messages.at(-1).data.turnoverRate, null);
    assert.deepEqual(resolveQuote.symbols, ['sh600519']);
    resolveQuote.resolve({ quotes: new Map([['sh600519', { turnoverRate: 3.25, timestamp: '20261102100500' }]]) });
    await pending;
    assert.equal(s.data.turnoverRate, 3.25);
    assert.equal(s.data.turnoverTimestamp, '20261102100500');
    assert.equal(s.panel.webview.messages.at(-1).data.turnoverRate, 3.25);
  } finally {
    h.c.dispose();
  }
});
test('图表报价缺少当日最高最低时异步获取，失败及过时行情不覆盖图表', async () => {
  const h = setup((symbol, mode) => ({
    symbol,
    mode,
    name: '测试股',
    bars: [{ close: 10 }],
    turnoverApplicable: true,
    turnoverRate: 3,
    dailyHigh: null,
    dailyLow: null,
    dailyQuoteTimestamp: null
  }));
  let finish;
  h.c.quoteProvider = {
    load: () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  };
  try {
    await h.c.open('600519');
    const s = h.c.panels.get('sh600519'),
      pending = h.mode(s, 'intraday');
    await new Promise(setImmediate);
    assert.equal(s.data.dailyHigh, null);
    assert.equal(s.data.turnoverRate, 3);
    finish({ quotes: new Map([['sh600519', { high: 12, low: 8, timestamp: '20261102113234' }]]) });
    await pending;
    assert.equal(s.data.dailyHigh, 12);
    assert.equal(s.data.dailyLow, 8);
    assert.equal(s.data.dailyQuoteTimestamp, '20261102113234');
    assert.equal(s.data.turnoverRate, 3);
    h.setNow('2026-10-26T10:30:12+08:00');
    let old = h.c.refresh(s);
    await new Promise(setImmediate);
    const done = finish;
    await h.c.open('000001');
    done({ quotes: new Map([['sh600519', { high: 13, low: 7, timestamp: '20261102113300' }]]) });
    await old;
    assert.equal(s.data, null);
    assert.equal(s.symbol, 'sz000001');
    h.c.quoteProvider = {
      load: async () => {
        throw new Error('offline');
      }
    };
    await h.mode(s, 'intraday');
    assert.equal(s.data.dailyHigh, null);
    assert.ok(!s.panel.webview.messages.some((m) => m.type === 'error'));
  } finally {
    h.c.dispose();
  }
});
test('补充日高低时振幅昨收采用同一份备用报价，缺失时不借用旧昨收', async () => {
  for (const quotePreviousClose of [10, null]) {
    const h = setup((symbol, mode) => ({
      symbol,
      mode,
      name: '测试股',
      date: '2026-11-02',
      bars: [{ close: 10 }],
      previousClose: 8,
      dailyHigh: null,
      dailyLow: null,
      dailyPreviousClose: 8,
      dailyQuoteTimestamp: null
    }));
    let finish;
    let calls = 0;
    h.c.quoteProvider = {
      load: () => {
        calls++;
        return new Promise((resolve) => {
          finish = resolve;
        });
      }
    };
    try {
      await h.c.open('600519');
      const s = h.c.panels.get('sh600519');
      const pending = h.mode(s, 'intraday');
      await new Promise(setImmediate);
      assert.equal(s.panel.webview.messages.at(-1).data.dailyHigh, null, '备用报价不能阻塞首次显示图表');
      finish({
        quotes: new Map([
          ['sh600519', { high: 12, low: 9, previousClose: quotePreviousClose, timestamp: '20261102113234' }]
        ])
      });
      await pending;
      assert.equal(calls, 1);
      assert.equal(s.data.previousClose, 8);
      assert.equal(s.data.dailyHigh, 12);
      assert.equal(s.data.dailyLow, 9);
      assert.equal(s.data.dailyPreviousClose, quotePreviousClose);
      assert.equal(s.data.dailyQuoteTimestamp, '20261102113234');
      assert.equal(s.panel.webview.messages.at(-1).data.dailyPreviousClose, quotePreviousClose);
    } finally {
      h.c.dispose();
    }
  }
});
test('备用报价日期早于已有最高价时不会混用不同快照', async () => {
  const h = setup((symbol, mode) => ({
    symbol,
    mode,
    name: '测试股',
    bars: [{ close: 10 }],
    turnoverApplicable: true,
    turnoverRate: 1,
    dailyHigh: 12,
    dailyLow: null,
    dailyQuoteTimestamp: '20261102113234'
  }));
  h.c.quoteProvider = {
    load: async () => ({ quotes: new Map([['sh600519', { high: 11, low: 8, timestamp: '20261101150000' }]]) })
  };
  try {
    await h.c.open('600519');
    const s = h.c.panels.get('sh600519');
    await h.mode(s, 'intraday');
    assert.equal(s.data.dailyHigh, 12);
    assert.equal(s.data.dailyLow, null);
    assert.equal(s.data.dailyQuoteTimestamp, '20261102113234');
  } finally {
    h.c.dispose();
  }
});
test('换手率备用请求失败或切股后返回不会破坏现有图表', async () => {
  let finish;
  const h = setup((symbol, mode) => ({
    symbol,
    mode,
    name: '测试股',
    bars: [{ close: 10 }],
    turnoverApplicable: true,
    turnoverRate: null
  }));
  h.c.quoteProvider = {
    load: () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  };
  try {
    await h.c.open('600519');
    const s = h.c.panels.get('sh600519'),
      old = h.mode(s, 'intraday');
    await new Promise(setImmediate);
    const done = finish;
    await h.c.open('000001');
    done({ quotes: new Map([['sh600519', { turnoverRate: 9, timestamp: '20261102100500' }]]) });
    await old;
    assert.equal(s.symbol, 'sz000001');
    assert.equal(s.data, null);
    h.c.quoteProvider = {
      load: async () => {
        throw new Error('断网');
      }
    };
    await h.mode(s, 'daily');
    assert.equal(s.data.turnoverRate, null);
    assert.ok(!s.panel.webview.messages.some((m) => m.type === 'error'));
  } finally {
    h.c.dispose();
  }
});

test('首次详情默认内置分时，设置与显式类型可覆盖，HTML不预加载第三方网页', async () => {
  const h = setup();
  try {
    await h.c.open('600105');
    let s = h.c.panels.get('sh600105');
    assert.equal(s.mode, 'intraday');
    assert.doesNotMatch(s.panel.webview.html, /<iframe[^>]+\ssrc=/);
    assert.match(s.panel.webview.html, /<a [^>]*href="https:\/\/www\.xueqiu\.com\/S\/SH600105\/hots"/);
    assert.ok(s.panel.webview.html.indexOf('id="detail"') < s.panel.webview.html.indexOf('id="plot"'));
    assert.match(
      s.panel.webview.html,
      /class="selected-details"[^>]*>\s*<section id="etf-reference"[^>]*hidden><\/section>\s*<div id="detail"/
    );
    assert.doesNotMatch(s.panel.webview.html, /id="daily-extremes"/);
    await h.mode(s, 'intraday');
    assert.equal(h.calls(), 1);
    s.panel.dispose();
    h.values.set('aShareTurnover.charts.defaultMode', 'daily');
    await h.c.open('600105');
    s = h.c.panels.get('sh600105');
    assert.equal(s.mode, 'daily');
    s.panel.dispose();
    await h.c.open('600105', 'chips');
    assert.equal(h.c.panels.get('sh600105').mode, 'chips');
  } finally {
    h.c.dispose();
  }
});

test('快速切股再返回复用10秒内数据，缓存按股票和类型隔离，手动刷新限频', async () => {
  const h = setup();
  try {
    await h.c.open('600105');
    const s = h.c.panels.get('sh600105');
    await h.mode(s, 'intraday');
    await h.c.open('000001');
    await h.mode(s, 'intraday');
    assert.equal(h.calls(), 2);
    await h.c.open('600105');
    await h.mode(s, 'intraday');
    assert.equal(h.calls(), 2);
    assert.equal(s.data.symbol, 'sh600105');
    await h.c.refreshActive();
    assert.equal(h.calls(), 2);
    h.setNow('2026-10-26T10:30:02+08:00');
    await h.c.refreshActive();
    assert.equal(h.calls(), 3);
    await h.c.refreshActive();
    assert.equal(h.calls(), 3);
    await h.mode(s, 'daily');
    assert.equal(h.calls(), 4);
    assert.equal(s.data.mode, 'daily');
    await h.mode(s, 'intraday');
    assert.equal(h.calls(), 4);
    assert.equal(s.data.mode, 'intraday');
    h.setNow('2026-10-26T10:30:12+08:00');
    h.c.tick();
    await s.inflight;
    assert.equal(h.calls(), 5);
  } finally {
    h.c.dispose();
  }
});
test('同一个股复用图表标签，iframe模式不会每10秒重新加载网页', async () => {
  const h = setup();
  try {
    await h.c.open('600519', 'eastmoney');
    const state = h.c.panels.get('sh600519'),
      html = state.panel.webview.html;
    assert.match(html, /data-regular-url="https:\/\/quote\.eastmoney\.com\/basic\/full\.html\?mcid=1\.600519/);
    assert.doesNotMatch(html, /<iframe[^>]+\ssrc=/);
    assert.match(html, /frame-src https:\/\/quote\.eastmoney\.com/);
    await h.c.open({ symbol: 'sh600519' });
    h.c.tick();
    assert.equal(h.panels.length, 1);
    assert.equal(state.panel.revealCalls, 1);
    assert.equal(h.calls(), 0);
    assert.equal(state.panel.webview.html, html);
  } finally {
    h.c.dispose();
  }
});
test('不同个股复用同一标签，保留筹码盘口模式；同一个股重复点击不重载', async () => {
  const h = setup();
  try {
    await h.c.open('600105');
    const s = h.c.panels.get('sh600105'),
      panel = s.panel;
    await h.mode(s, 'chips');
    const token = s.token;
    await h.c.open('000001');
    assert.equal(h.panels.length, 1);
    assert.equal(h.c.panels.size, 1);
    assert.equal(h.c.panels.get('sz000001'), s);
    assert.equal(s.panel, panel);
    assert.equal(s.mode, 'chips');
    assert.notEqual(s.token, token);
    assert.match(panel.webview.html, /h5chart-iframe\.html\?code=000001&amp;market=0/);
    const html = panel.webview.html;
    await h.c.open('000001');
    h.c.tick();
    assert.equal(panel.webview.html, html);
    assert.equal(h.calls(), 0);
    assert.equal(h.c.getState('sh600105'), undefined);
  } finally {
    h.c.dispose();
  }
});
test('筹码模式切换指数或ETF时退回内置分时并禁用不支持的入口', async () => {
  const h = setup();
  try {
    await h.c.open('600105', 'chips');
    await h.c.open('sh000001');
    const s = h.c.panels.get('sh000001');
    assert.equal(s.mode, 'intraday');
    assert.match(s.panel.webview.html, /data-chips-url=""/);
    await h.c.open('sh510300', 'chips');
    assert.equal(s.mode, 'intraday');
    await h.c.open('bj920002', 'chips');
    assert.equal(s.mode, 'intraday');
    assert.equal(h.panels.length, 1);
  } finally {
    h.c.dispose();
  }
});
test('Webview尚未就绪时切换模式，以最后一次选择初始化且不重复加载同个股票', async () => {
  const h = setup();
  try {
    await h.c.open('600105');
    const s = h.c.panels.get('sh600105'),
      html = s.panel.webview.html;
    await h.c.open('600105', 'chips');
    assert.equal(s.ready, false);
    assert.equal(s.mode, 'chips');
    assert.equal(s.panel.webview.html, html);
    h.c.receive(s, { action: 'ready', token: s.token });
    assert.equal(s.panel.webview.messages.at(-1).mode, 'chips');
    h.setNow('2026-10-26T10:31:00+08:00');
    h.c.tick();
    assert.equal(h.calls(), 0);
  } finally {
    h.c.dispose();
  }
});
test('插件内图表交易期间10秒轮询，可见性和午休暂停，刷新仅发消息不替换HTML', async () => {
  const h = setup();
  try {
    await h.c.open('600519');
    const s = h.c.panels.get('sh600519'),
      html = s.panel.webview.html;
    await h.mode(s, 'intraday');
    assert.equal(h.calls(), 1);
    h.setNow('2026-10-26T10:30:09+08:00');
    h.c.tick();
    assert.equal(h.calls(), 1);
    h.setNow('2026-10-26T10:30:10+08:00');
    h.c.tick();
    await s.inflight;
    assert.equal(h.calls(), 2);
    s.panel.setVisible(false);
    h.setNow('2026-10-26T10:30:20+08:00');
    h.c.tick();
    assert.equal(h.calls(), 2);
    s.panel.setVisible(true);
    await s.inflight;
    assert.equal(h.calls(), 3);
    h.setNow('2026-10-26T12:00:00+08:00');
    h.c.tick();
    assert.equal(h.calls(), 3);
    assert.equal(s.panel.webview.html, html);
    assert.ok(s.panel.webview.messages.some((m) => m.type === 'data'));
  } finally {
    h.c.dispose();
  }
});
test('切换图表类型取消旧请求，迟到结果不覆盖新图，关闭标签释放资源', async () => {
  const requests = [];
  const h = setup((symbol, mode, signal) => new Promise((resolve) => requests.push({ mode, signal, resolve })));
  try {
    await h.c.open('600519');
    const s = h.c.panels.get('sh600519');
    const first = h.mode(s, 'intraday'),
      second = h.mode(s, 'daily');
    assert.equal(requests[0].signal.aborted, true);
    requests[1].resolve({ name: '测试股', mode: 'daily' });
    await second;
    requests[0].resolve({ name: '迟到旧数据', mode: 'intraday' });
    await first;
    assert.equal(s.data.mode, 'daily');
    assert.equal(s.panel.webview.messages.filter((m) => m.type === 'data').length, 1);
    s.panel.dispose();
    assert.equal(h.c.panels.size, 0);
  } finally {
    h.c.dispose();
  }
});
test('切换个股取消旧行情请求及旧页面消息，迟到结果不能覆盖新股票', async () => {
  const requests = [];
  const h = setup((symbol, mode, signal) => new Promise((resolve) => requests.push({ symbol, signal, resolve })));
  try {
    await h.c.open('600105');
    const s = h.c.panels.get('sh600105'),
      token = s.token;
    const old = h.mode(s, 'intraday');
    await h.c.open('000001');
    assert.equal(requests[0].signal.aborted, true);
    await h.c.receive(s, { action: 'mode-ready', mode: 'chips', token });
    assert.equal(s.mode, 'intraday');
    await h.c.receive(s, { action: 'external', token });
    assert.equal(h.opened.length, 0);
    const current = h.mode(s, 'intraday');
    requests[1].resolve({ symbol: 'sz000001', mode: 'intraday', name: '平安银行', bars: [] });
    await current;
    requests[0].resolve({ symbol: 'sh600105', mode: 'intraday', name: '过期永鼎', bars: [] });
    await old;
    assert.equal(s.data.symbol, 'sz000001');
    assert.equal(s.panel.title, '平安银行 · 行情');
    assert.equal(s.panel.webview.messages.filter((m) => m.type === 'data').length, 1);
    s.panel.dispose();
    assert.equal(h.c.panels.size, 0);
    await h.c.open('600105');
    assert.equal(h.panels.length, 2);
    assert.equal(h.c.panels.size, 1);
  } finally {
    h.c.dispose();
  }
});
test('iframe不能传入任意URL打开系统浏览器，消息令牌不匹配时忽略', async () => {
  const h = setup();
  try {
    await h.c.open('sh000001', 'eastmoney');
    const s = h.c.panels.get('sh000001');
    await h.c.receive(s, { action: 'external', token: 'wrong', url: 'https://evil.example' });
    assert.equal(h.opened.length, 0);
    await h.c.receive(s, { action: 'external', token: s.token, url: 'https://evil.example' });
    assert.deepEqual(h.opened, ['https://quote.eastmoney.com/basic/full.html?mcid=1.000001']);
    await h.c.open('600105', 'chips');
    await h.c.receive(s, { action: 'external', token: s.token, url: 'https://evil.example' });
    assert.equal(h.opened.at(-1), 'https://quote.eastmoney.com/basic/h5chart-iframe.html?code=600105&market=1');
    await h.c.open('https://evil.example');
    assert.equal(h.panels.length, 1);
  } finally {
    h.c.dispose();
  }
});

test('工具栏移除重复的内置周期，仅保留网页来源；网页可返回上次内置周期', async () => {
  const h = setup();
  try {
    await h.c.open('600105');
    const s = h.c.panels.get('sh600105');
    h.c.receive(s, { action: 'ready', token: s.token });
    h.c.changeMode(s, 'm15');
    let items;
    h.api.window.showQuickPick = async (list) => {
      items = list;
      return list.find((item) => item.mode === 'chips');
    };
    await h.c.chooseMode();
    assert.equal(s.mode, 'chips');
    assert.deepEqual(
      items.map((item) => item.mode),
      ['eastmoney', 'chips']
    );
    assert.equal(s.panel.webview.messages.at(-1).type, 'select-mode');
    h.api.window.showQuickPick = async (list) => {
      items = list;
      return undefined;
    };
    await h.c.chooseMode();
    assert.equal(s.mode, 'chips');
    assert.deepEqual(
      items.map((item) => item.mode),
      ['m15', 'eastmoney', 'chips']
    );
    assert.equal(items[0].label, '返回内置图表');
    assert.equal(items.find((item) => item.mode === 'chips').description, '当前图表');
    h.api.window.showQuickPick = async (list) => list.find((item) => item.label === '返回内置图表');
    await h.c.chooseMode();
    assert.equal(s.mode, 'm15');
    h.c.changeMode(s, 'chips');
    h.api.window.showQuickPick = async (list) => {
      items = list;
      return undefined;
    };
    await h.c.open('sh000001');
    await h.c.chooseMode();
    assert.equal(s.mode, 'intraday');
    assert.equal(
      items.some((item) => item.mode === 'chips'),
      false
    );
    assert.deepEqual(
      items.map((item) => item.mode),
      ['eastmoney']
    );
    h.c.changeMode(s, 'eastmoney');
    h.api.window.showQuickPick = async (list) => list.find((item) => item.label === '返回内置图表');
    await h.c.chooseMode();
    assert.equal(s.mode, 'intraday');
    assert.doesNotMatch(s.panel.webview.html, /<header|<nav|id="hint"|id="refresh"|id="external"/);
  } finally {
    h.c.dispose();
  }
});
test('类型菜单打开后切换个股或关闭详情，旧选择不影响新股票', async () => {
  const h = setup();
  try {
    await h.c.open('600105');
    const s = h.c.panels.get('sh600105');
    let finish;
    h.api.window.showQuickPick = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const pending = h.c.chooseMode();
    await h.c.open('000001');
    finish({ mode: 'daily' });
    await pending;
    assert.equal(s.mode, 'intraday');
    const closing = h.c.chooseMode();
    s.panel.dispose();
    finish({ mode: 'chips' });
    await closing;
    assert.equal(h.c.panels.size, 0);
  } finally {
    h.c.dispose();
  }
});
test('右上角刷新和浏览器打开作用于当前详情股票；可见但未聚焦的分组也可使用', async () => {
  const h = setup();
  try {
    await h.c.open('600105', 'chips');
    const s = h.c.panels.get('sh600105');
    s.panel.active = false;
    h.c.refreshActive();
    assert.equal(s.panel.webview.messages.length, 0);
    h.c.receive(s, { action: 'ready', token: s.token });
    assert.deepEqual(
      s.panel.webview.messages.slice(-2).map((m) => m.type),
      ['select-mode', 'refresh']
    );
    assert.equal(h.calls(), 0);
    await h.c.openActiveExternal();
    assert.match(h.opened.at(-1), /code=600105&market=1/);
    await h.c.open('000001', 'intraday');
    await h.mode(s, 'intraday');
    const html = s.panel.webview.html;
    h.setNow('2026-10-26T10:30:02+08:00');
    await h.c.refreshActive();
    assert.equal(h.calls(), 2);
    assert.equal(s.panel.webview.html, html);
    await h.c.openActiveExternal();
    assert.match(h.opened.at(-1), /sz000001/);
    s.panel.setVisible(false);
    const messages = s.panel.webview.messages.length,
      opened = h.opened.length;
    await h.c.refreshActive();
    await h.c.openActiveExternal();
    assert.equal(s.panel.webview.messages.length, messages);
    assert.equal(h.opened.length, opened);
  } finally {
    h.c.dispose();
  }
});
test('快速切换类型后，迟到的页面确认不能恢复旧模式或请求旧行情', async () => {
  const h = setup();
  try {
    await h.c.open('600105');
    const s = h.c.panels.get('sh600105');
    h.c.receive(s, { action: 'ready', token: s.token });
    h.c.changeMode(s, 'daily');
    h.c.changeMode(s, 'chips');
    await h.c.receive(s, { action: 'mode-ready', mode: 'daily', token: s.token });
    assert.equal(s.mode, 'chips');
    assert.equal(h.calls(), 0);
  } finally {
    h.c.dispose();
  }
});

test('指标默认MACD，兼容命令面板切换，跨股票及重开保留并拒绝迟到选择', async () => {
  const h = setup();
  try {
    await h.c.open('600105', 'weekly');
    const s = h.c.panels.get('sh600105');
    await h.mode(s, 'weekly');
    assert.equal(h.c.getState('sh600105').indicator, 'macd');
    const before = h.calls();
    h.api.window.showQuickPick = async (items) => items.find((item) => item.indicator === 'rsi');
    await h.c.chooseIndicator();
    assert.equal(h.calls(), before);
    assert.equal(s.panel.webview.messages.at(-1).type, 'select-indicator');
    assert.equal(h.store.get('chartIndicator'), 'rsi');
    await h.c.open('000001');
    await h.mode(s, 'weekly');
    assert.equal(h.c.getState('sz000001').indicator, 'rsi');
    let finish;
    h.api.window.showQuickPick = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const pending = h.c.chooseIndicator();
    await h.c.open('600105', 'monthly');
    finish({ indicator: 'kdj' });
    await pending;
    assert.equal(h.c.indicator, 'rsi');
    s.panel.dispose();
    await h.c.open('000001', 'monthly');
    assert.equal(h.c.getState('sz000001').indicator, 'rsi');
  } finally {
    h.c.dispose();
  }
});

test('页面切副图只更新指标并持久化，校验来源、就绪状态及白名单', async () => {
  const h = setup();
  try {
    await h.c.open('600105', 'weekly');
    const s = h.c.panels.get('sh600105'),
      token = s.token;
    const choose = (indicator, extra = {}) => h.c.receive(s, { action: 'indicator', indicator, token, ...extra });
    choose('rsi');
    assert.equal(h.c.indicator, 'macd');
    await h.mode(s, 'weekly');
    const calls = h.calls(),
      html = s.panel.webview.html;
    choose('kdj');
    assert.equal(h.c.indicator, 'kdj');
    assert.equal(h.store.get('chartIndicator'), 'kdj');
    assert.equal(s.panel.webview.messages.at(-1).indicator, 'kdj');
    const messages = s.panel.webview.messages.length;
    choose('kdj');
    choose('invalid');
    choose('rsi', { token: 'old-token' });
    assert.equal(s.panel.webview.messages.length, messages);
    assert.equal(h.c.indicator, 'kdj');
    choose('none');
    assert.equal(h.store.get('chartIndicator'), 'none');
    assert.equal(s.mode, 'weekly');
    assert.equal(h.calls(), calls);
    assert.equal(s.panel.webview.html, html);
    await h.c.open('000001');
    choose('rsi');
    assert.equal(h.c.indicator, 'none');
    await h.mode(s, 'chips');
    h.c.receive(s, { action: 'indicator', indicator: 'rsi', token: s.token });
    assert.equal(h.c.indicator, 'none');
  } finally {
    h.c.dispose();
  }
});

test('页面切周期同步宿主并取消旧请求，重复点击不重载，拒绝旧股票和非法周期', async () => {
  const h = setup();
  try {
    await h.c.open('600105');
    const s = h.c.panels.get('sh600105');
    await h.mode(s, 'intraday');
    const html = s.panel.webview.html,
      token = s.token;
    h.c.receive(s, { action: 'period', mode: 'weekly', token });
    assert.equal(s.mode, 'weekly');
    assert.equal(s.panel.webview.html, html);
    await h.c.receive(s, { action: 'mode-ready', mode: 'weekly', token });
    const calls = h.calls(),
      messages = s.panel.webview.messages.length;
    h.c.receive(s, { action: 'period', mode: 'weekly', token });
    assert.equal(h.calls(), calls);
    assert.equal(s.panel.webview.messages.length, messages);
    for (const mode of ['chips', 'eastmoney', 'https://evil.example'])
      h.c.receive(s, { action: 'period', mode, token });
    assert.equal(s.mode, 'weekly');
    h.c.receive(s, { action: 'period', mode: 'monthly', token });
    h.c.receive(s, { action: 'period', mode: 'intraday', token });
    await h.c.receive(s, { action: 'mode-ready', mode: 'monthly', token });
    assert.equal(h.calls(), calls);
    await h.c.open('000001');
    h.c.receive(s, { action: 'period', mode: 'monthly', token });
    assert.equal(s.mode, 'intraday');
  } finally {
    h.c.dispose();
  }
});

test('五日分时按钮在图表内，切换后按10秒刷新并复用详情标签', async () => {
  const h = setup();
  try {
    await h.c.open('600105');
    const s = h.c.panels.get('sh600105');
    assert.match(s.panel.webview.html, /data-period="intraday5"[^>]*>5日分时/);
    await h.mode(s, 'intraday');
    h.c.receive(s, { action: 'period', mode: 'intraday5', token: s.token });
    assert.equal(s.mode, 'intraday5');
    await h.c.receive(s, { action: 'mode-ready', mode: 'intraday5', token: s.token });
    assert.equal(s.data.mode, 'intraday5');
    assert.equal(h.calls(), 2);
    h.setNow('2026-10-26T10:30:10+08:00');
    h.c.tick();
    await s.inflight;
    assert.equal(h.calls(), 3);
    await h.c.open('000001');
    assert.equal(h.panels.length, 1);
    assert.equal(s.mode, 'intraday5');
  } finally {
    h.c.dispose();
  }
});
