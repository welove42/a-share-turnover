'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');
const key = 'aShareTurnover.charts.commentsEnabled';
const settle = () => new Promise((resolve) => setImmediate(resolve));

function fixture(enabled = true) {
  const h = harness({ [key]: enabled });
  const { ChartController } = h.load('../dist/features/charts/controller.js');
  const requests = [];
  let time = Date.parse('2026-11-30T10:30:00+08:00');
  const c = new ChartController(h.context, {
    now: () => new Date(time),
    provider: { load: async () => ({ bars: [] }) },
    commentProvider: {
      load: (symbol, signal) =>
        new Promise((resolve, reject) =>
          requests.push({
            symbol,
            signal,
            resolve: (items) => resolve({ items, unavailable: [] }),
            reject
          })
        )
    }
  });
  const open = async (symbol, mode = 'eastmoney') => {
    await c.open(symbol, mode);
    const state = c.panels.get(symbol);
    if (!state.ready) {
      c.receive(state, { action: 'ready', comments: true, token: state.token });
      c.receive(state, { action: 'mode-ready', mode: state.mode, token: state.token });
    }
    return state;
  };
  return {
    ...h,
    c,
    requests,
    open,
    advance: (ms) => {
      time += ms;
    }
  };
}
const comments = (s) => s.panel.webview.messages.filter((m) => m.type === 'comments');
const item = (id) => ({ id, text: '测试评论', time: '2026-11-30 10:29:00', source: '测试', author: '股友' });

test('个股详情先请求主图，股评、实时行情和历史换手率挂起时仍能显示首批价格', async () => {
  const h = harness();
  const { ChartController } = h.load('../dist/features/charts/controller.js');
  const price = Promise.withResolvers();
  const quote = Promise.withResolvers();
  const rates = Promise.withResolvers();
  const discussion = Promise.withResolvers();
  const started = [];
  const symbol = 'sh600105';
  const mode = 'daily';
  const c = new ChartController(h.context, {
    provider: {
      load: () => {
        started.push('price');
        return price.promise;
      },
      loadHistoricalTurnover: () => {
        started.push('rates');
        return rates.promise;
      }
    },
    quoteProvider: {
      load: () => {
        started.push('quote');
        return quote.promise;
      }
    },
    commentProvider: {
      load: () => {
        started.push('comments');
        return discussion.promise;
      }
    }
  });
  try {
    await c.open(symbol, mode);
    const state = c.panels.get(symbol);
    const token = state.token;
    c.receive(state, { action: 'ready', comments: true, token });
    assert.equal(state.panel.webview.messages.at(-1).type, 'select-mode');
    c.receive(state, { action: 'mode-ready', mode: 'intraday', token });
    assert.deepEqual(started, []);
    const refresh = c.receive(state, { action: 'mode-ready', mode, token });
    assert.deepEqual(started, ['price', 'comments']);
    price.resolve({
      symbol,
      mode,
      bars: [{ time: '2026-11-30', close: 44 }],
      turnoverApplicable: true,
      turnoverRate: null
    });
    await settle();
    assert.deepEqual(started, ['price', 'comments', 'quote', 'rates']);
    const first = state.panel.webview.messages.find((message) => message.type === 'data');
    assert.equal(first.data.bars[0].close, 44);
    assert.equal(first.data.historicalStatus, 'loading');
    assert.equal(comments(state).at(-1).status, 'loading');
    discussion.reject(new Error('股吧不可用'));
    await settle();
    assert.equal(comments(state).at(-1).status, 'error');
    assert.equal(state.data.bars[0].close, 44);
    assert.ok(!state.panel.webview.messages.some((message) => message.type === 'error'));
    quote.resolve({ quotes: new Map() });
    rates.resolve(new Map([['2026-11-30', 1.5]]));
    await refresh;
    assert.equal(state.data.bars[0].historicalTurnover, 1.5);
  } finally {
    c.dispose();
  }
});

test('详情图共享开关，开启按股票加载，缓存一分钟且独立于行情轮询', async () => {
  const f = fixture(false);
  try {
    const s = await f.open('sh600105');
    assert.equal(comments(s).at(-1).enabled, false);
    assert.equal(f.requests.length, 0);
    await f.c.receive(s, { action: 'set-comments', enabled: true, token: s.token });
    assert.equal(f.values.get(key), true);
    assert.equal(f.requests.length, 1);
    await f.open('sh600105');
    assert.equal(f.requests.length, 1);
    f.requests[0].resolve([item('1')]);
    await settle();
    assert.deepEqual(comments(s).at(-1).items, [item('1')]);
    await f.open('sh600519', 'daily');
    assert.equal(f.requests[1].symbol, 'sh600519');
    await f.open('sh600105');
    assert.equal(f.requests[1].signal.aborted, true);
    const last = comments(s).at(-1);
    assert.equal(last.symbol, 'sh600105');
    assert.deepEqual(last.items, [item('1')]);
    f.requests[1].resolve([item('wrong')]);
    await settle();
    assert.equal(comments(s).at(-1), last);
    f.advance(65_000);
    f.c.tick();
    assert.equal(f.requests.length, 2);
    s.panel.setVisible(false);
    s.panel.setVisible(true);
    assert.equal(f.requests.length, 3);
    await f.c.receive(s, { action: 'set-comments', token: s.token, enabled: false });
    assert.equal(f.requests[2].signal.aborted, true);
    assert.equal(f.values.get(key), false);
    f.requests[2].resolve([item('late')]);
    await settle();
    assert.deepEqual(comments(s).at(-1).items, []);
    assert.equal(comments(s).at(-1).status, 'idle');
  } finally {
    f.c.dispose();
  }
});

test('编辑器隐藏、老板键及关闭会取消弹幕；外部设置变更和错误退避生效', async () => {
  const f = fixture();
  try {
    const s = await f.open('sh600105');
    s.panel.setVisible(false);
    assert.equal(f.requests[0].signal.aborted, true);
    await f.api.workspace.getConfiguration('aShareTurnover').update('charts.commentsEnabled', false);
    s.panel.setVisible(true);
    assert.equal(f.requests.length, 1);
    assert.equal(comments(s).at(-1).enabled, false);
    await f.api.workspace.getConfiguration('aShareTurnover').update('charts.commentsEnabled', true);
    f.requests[1].reject(new Error('离线'));
    await settle();
    await f.open('sh600105');
    assert.equal(f.requests.length, 2);
    assert.equal(comments(s).at(-1).status, 'error');
    f.advance(31_000);
    await f.open('sh600105');
    assert.equal(f.requests.length, 3);
    f.c.setHidden(true);
    assert.equal(f.requests[2].signal.aborted, true);
    f.c.setHidden(false);
    const next = await f.open('sh600519');
    next.panel.dispose();
    assert.equal(f.requests[3].signal.aborted, true);
    const index = await f.open('sh000001');
    assert.equal(comments(index).at(-1).supported, false);
    assert.equal(f.requests.length, 4);
  } finally {
    f.c.dispose();
  }
});
