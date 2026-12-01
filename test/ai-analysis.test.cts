'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');
const { secretId } = require('../dist/features/ai/client.js');
const { AnalysisContext } = require('../dist/features/ai/context.js');
const tick = () => new Promise((resolve) => setImmediate(resolve));
const configuration = { url: 'https://example.com/v1', model: 'test' };
const sample = () => ({
  quote: { symbol: 'sh600519', name: '贵州茅台', price: 1500, timestamp: '20261105150000' },
  capturedAt: '2026-11-05T07:00:00Z'
});
async function setup(options = {}, configured = true) {
  const h = harness();
  h.api.commands = { executeCommand: async () => {} };
  const { AiAnalysisController } = h.load('../dist/features/ai/controller.js');
  if (configured) h.secrets.set(secretId(configuration.url), 'never-send-to-webview');
  const requests = [],
    c = new AiAnalysisController(h.context, {
      config: () => configuration,
      collect: async () => sample(),
      request: async (args) => {
        requests.push(args);
        args.onDelta?.('分析结果');
        return '分析结果';
      },
      ...options
    });
  const panel = h.api.window.createWebviewPanel('ai', '', 1, {});
  c.resolveWebviewView(panel);
  await c.ready;
  return { h, c, panel, requests };
}

function attributionSample() {
  const stock = { symbol: 'sz000333', name: '美的集团', weightPercent: 3.21, changePercent: 1.87, points: 2.14 };
  const group = { name: '家用电器', points: 2.46, weightPercent: 5.16, count: 3, stocks: [stock] };
  return {
    index: 'sz399001',
    indexName: '深证成指',
    period: '5m',
    tradeDate: '2026-12-01',
    asOf: Date.parse('2026-12-01T10:10:00+08:00'),
    fromTime: Date.parse('2026-12-01T10:05:00+08:00'),
    indexPrice: 12000.05,
    indexPoints: 3.4,
    indexPercent: 0.03,
    weightDate: '2026-10-30',
    weightSource: '指数公司月末权重',
    quoteSource: '腾讯行情',
    estimated: true,
    coverageWeightPercent: 22.93,
    coverageCount: 10,
    totalCount: 500,
    calculatedPoints: 1.58,
    residualPoints: 1.82,
    groups: [
      group,
      {
        ...group,
        name: '银行',
        points: -0.88,
        stocks: [{ symbol: 'sz000001', name: '平安银行', weightPercent: 1.2, changePercent: -0.4, points: -0.58 }]
      }
    ],
    concepts: [{ ...group, name: '重复主题' }],
    availablePeriods: { day: true, '5m': true, '30m': false },
    note: '本次仅覆盖已披露权重的成分。'
  };
}

test('指数归因直接发起首问，保留市场会话并可追问，切回历史时只发送一次所选区间', async () => {
  const collects = [];
  const { c, panel, requests } = await setup({
    collect: async (target) => {
      collects.push(target);
      return { ...sample(), target };
    }
  });
  const data = attributionSample();
  try {
    await c.openAttribution(data);
    assert.deepEqual(collects, []);
    assert.equal(requests.length, 1);
    const current = requests[0].messages.at(-1);
    assert.equal(current.role, 'user');
    for (const fragment of [
      '深证成指',
      data.index,
      '近5分钟',
      '2026-12-01 10:05:00',
      '10:10:00',
      '权重日期 2026-10-30',
      '腾讯行情',
      '指数公司月末权重',
      '估算',
      '10/500',
      '22.93%',
      '1.58 点',
      '1.82 点',
      '家用电器 2.46点',
      '银行 -0.88点',
      '美的集团(sz000333)',
      '平安银行(sz000001)',
      '贡献-0.58点'
    ]) {
      assert.ok(current.content.includes(fragment), fragment);
    }
    assert.doesNotMatch(current.content, /重复主题/);
    assert.equal(c.messages[0].content, current.content);
    const marketSession = c.sessionId;
    await c.analyze('刚才的主要拖累来自哪里？');
    assert.equal(requests.length, 2);
    assert.deepEqual(collects, [data.index]);
    assert.ok(requests[1].messages.some((m) => m.content === current.content));
    await c.open('sz000333');
    assert.equal(requests.length, 3);
    await c.openAttribution({ ...data, period: 'day', weightDate: null, coverageWeightPercent: null });
    assert.equal(c.sessionId, marketSession);
    assert.equal(requests.length, 4);
    assert.deepEqual(collects, [data.index, 'sz000333']);
    assert.match(requests[3].messages.at(-1).content, /当日[\s\S]*权重日期 未披露[\s\S]*覆盖权重 未知/);
    assert.doesNotMatch(JSON.stringify(panel.webview.messages), /never-send-to-webview/);
  } finally {
    c.dispose();
  }
});

test('追问刷新指数报价时仍把上次行业贡献的计算时点传给模型，最新归因需回到页面刷新解读', async () => {
  const { AgentData } = harness().load('../dist/features/ai/agent-data');
  const attribution = attributionSample();
  const refreshed = attribution.asOf + 15 * 60_000;
  const agentData = new AgentData({}, () => refreshed);
  agentData.execute = async (tool, args, target) => {
    if (tool === 'get_quote') return { symbol: target, price: 12025, timestamp: '20261201102500' };
    if (tool === 'get_technical') return { period: args.period, summary: { state: '已更新' } };
    if (tool === 'get_market')
      return {
        market: {
          amount: 2000,
          benchmarks: [{ price: 12025 }],
          markets: [{ breadth: { advancing: 200, declining: 100 } }]
        }
      };
    return { sectors: { applicable: false } };
  };
  const { c, requests } = await setup({ agentData });
  try {
    await c.openAttribution(attribution);
    const first = requests[0].messages.at(-1).content;
    assert.match(first, /行业贡献计算截至北京时间 2026-12-01 10:10:00/);
    assert.match(first, /回到「大盘归因」刷新并再次点击「AI 解读」/);
    await c.analyze('现在指数是多少，最新的行业贡献也更新了吗？');
    const request = requests.at(-1).messages;
    const market = JSON.parse(
      request
        .find((message) => message.content.startsWith('当前行情快照'))
        .content.split('\n')
        .slice(1)
        .join('\n')
    );
    assert.equal(market.capturedAt, new Date(refreshed).toISOString());
    assert.equal(market.quote.price, 12025);
    assert.match(market.notes.join('\n'), /行业贡献计算截至北京时间 2026-12-01 10:10:00/);
    assert.match(market.notes.join('\n'), /追问刷新指数或个股报价时，行业贡献仍沿用这个时点/);
    assert.match(market.notes.join('\n'), /回到「大盘归因」刷新并再次点击「AI 解读」/);
    assert.doesNotMatch(market.notes.join('\n'), /行业贡献计算截至北京时间 2026-12-01 10:25:00/);
  } finally {
    c.dispose();
  }
});

test('无有效归因、未积累区间基线、时间不一致或老板键隐藏时均不发送 AI 请求', async () => {
  const { c, requests } = await setup();
  const data = attributionSample();
  try {
    for (const value of [
      null,
      {},
      { ...data, groups: [] },
      { ...data, coverageCount: 0 },
      { ...data, fromTime: null },
      { ...data, period: '30m' },
      { ...data, weightDate: '2026-12-02' },
      { ...data, weightDate: '2026-11-31' },
      { ...data, tradeDate: '2026-11-30' },
      { ...data, indexPoints: NaN },
      { ...data, quoteSource: '' }
    ])
      await c.openAttribution(value);
    assert.equal(c.messages.length, 0);
    c.setHidden(true);
    await c.openAttribution(data);
    assert.equal(requests.length, 0);
  } finally {
    c.dispose();
  }
});

test('收盘尚未确认的页面快照将原始警示发送给 AI，并保留到可延续的行情备注', async () => {
  const { c, requests } = await setup();
  const warning = '仅取得 2026-12-01 14:58:30 的盘中快照，尚未确认当天收盘行情。';
  const data = {
    ...attributionSample(),
    period: 'day',
    fromTime: null,
    asOf: Date.parse('2026-12-01T14:58:30+08:00'),
    freshnessWarning: warning,
    note: warning + '参考权重采用上月末披露值。'
  };
  try {
    await c.openAttribution(data);
    assert.ok(requests[0].messages.at(-1).content.includes(warning));
    assert.ok(c.snapshot.notes.includes(warning));
    assert.ok(c.record().snapshot.notes.includes(warning));
  } finally {
    c.dispose();
  }
});

test('打开行业解读不会用页面数据学习用户画像，重复点击也不会并行启动另一轮', async () => {
  let finish;
  const requests = [];
  const { c } = await setup({
    interests: {
      noteSector() {},
      summary() {
        return null;
      }
    },
    requestTurn: (args) => {
      requests.push(args);
      return new Promise((resolve) => {
        finish = resolve;
      });
    }
  });
  try {
    const pending = c.openAttribution(attributionSample());
    await tick();
    assert.equal(requests.length, 1);
    assert.equal(c.busy, true);
    assert.match(requests[0].messages.at(-1).content, /行业点数贡献/);
    await c.openAttribution(attributionSample());
    assert.equal(requests.length, 1);
    finish({ content: '按照权重覆盖范围解读。', calls: [] });
    await pending;
    assert.equal(c.messages.length, 2);
  } finally {
    c.dispose();
  }
});

test('首次整理画像后带入分析，当前问题优先；追问不重复问仓位，关闭后不发送画像', async () => {
  const calls = [];
  const { c, h } = await setup({
    interests: {
      noteSector() {},
      summary() {
        return { horizonHint: '长期背景', confidence: '低', currentSymbol: 'sh600519' };
      }
    },
    requestTurn: async (args) => {
      calls.push(args);
      return {
        content: args.messages[0].content.startsWith('为行情分析更新全局用户画像')
          ? JSON.stringify({ observation: '近期查看月线，弱参考' })
          : '分析结果',
        calls: [],
        usage: { input_tokens: 100, output_tokens: 20 }
      };
    }
  });
  try {
    await c.open('sh600519');
    assert.equal(calls.length, 2);
    const focus = calls[1].messages.find((m) => m.content.startsWith('用户关注与画像'));
    assert.match(focus.content, /长期背景/);
    assert.match(focus.content, /"askHolding":true/);
    assert.match(focus.content, /"risk":"unknown"/);
    assert.equal(h.store.get('ai.preparationDiagnostic.v1')[0].inputTokens, 100);
    await c.analyze('只解释MACD');
    assert.equal(calls.length, 3);
    assert.match(calls[2].messages.find((m) => m.content.startsWith('用户关注与画像')).content, /"askHolding":false/);
    assert.equal(calls[2].messages.at(-1).content, '只解释MACD');
    h.values.set('aShareTurnover.ai.profileEnabled', false);
    await c.analyze('我想解释RSI');
    assert.equal(calls.length, 4);
    assert.match(calls[3].messages.find((m) => m.content.startsWith('用户关注与画像')).content, /"profile":null/);
  } finally {
    c.dispose();
  }
});
test('未配置不请求，配置后点击即分析；行情追问自动刷新，历史仍可继续', async () => {
  let collects = 0;
  const { h, c, panel, requests } = await setup(
    {
      collect: async () => {
        collects++;
        return sample();
      }
    },
    false
  );
  try {
    await c.open('sh600519');
    assert.equal(requests.length, 0);
    assert.equal(collects, 0);
    assert.match(c.status, /设置/);
    h.secrets.set(secretId(configuration.url), 'never-send-to-webview');
    await c.analyze();
    assert.equal(requests.length, 1);
    assert.equal(collects, 1);
    // Output guidance must reach the actual request, including follow-ups to saved conversations.
    assert.match(requests[0].messages[0].content, /## 一句话结论/);
    assert.match(requests[0].messages[0].content, /## 接下来盯什么/);
    assert.match(requests[0].messages[0].content, /必要术语当场翻译/);
    assert.doesNotMatch(requests[0].messages[0].content, /600至900/);
    await c.analyze('有什么风险？');
    assert.equal(collects, 2);
    assert.equal(requests[1].messages.length, 5);
    assert.equal(requests[1].messages.at(-1).content, '有什么风险？');
    assert.equal(requests[1].messages[0].content, requests[0].messages[0].content);
    assert.match(requests[1].messages[0].content, /追问直接回答当前问题/);
    await c.analyze();
    assert.equal(collects, 3);
    assert.equal(c.history.length, 2);
    assert.doesNotMatch(JSON.stringify(panel.webview.messages), /never-send-to-webview/);
  } finally {
    c.dispose();
  }
});
test('多周期实际请求只携带一次摘要，追问和历史保留完整快照，旧快照不会伪造周月数据', async () => {
  const snapshot = {
    ...sample(),
    coverage: [{ label: '多周期', detail: '齐全' }],
    daily: { date: '2026-11-09', indicators: { MA20: 20 } },
    timeframes: {
      monthly: { state: '偏弱' },
      weekly: { state: '偏弱' },
      daily: { state: '偏强' },
      intraday: { time: '1500' }
    }
  };
  let count = 0;
  const { c, requests } = await setup({
    collect: async () => {
      count++;
      return snapshot;
    }
  });
  try {
    await c.open('sh600519');
    const sent = JSON.parse(requests[0].messages[1].content.split('\n').slice(1).join('\n'));
    assert.deepEqual(sent.timeframes, snapshot.timeframes);
    assert.equal(sent.daily, undefined);
    assert.equal(sent.coverage, undefined);
    const { agent, ...stored } = c.snapshot;
    assert.deepEqual(stored, snapshot);
    assert.equal(agent.report.requests, 1);
    assert.match(requests[0].messages[0].content, /周期冲突/);
    assert.match(requests[0].messages[0].content, /旧对话没有多周期/);
    await c.analyze('为什么周线和日线不同？');
    assert.equal(count, 1);
    assert.equal(requests[1].messages[1].content, requests[0].messages[1].content);
  } finally {
    c.dispose();
  }
});
test('页内对象选择提供自选与大盘，打开和刷新名单不调用 AI，不再弹 QuickPick', async () => {
  const stocks = {
    config: { symbols: ['sh601138', 'sh563530', 'sh601138', 'hk00700'] },
    quotes: new Map([
      ['sh601138', { name: '工业富联' }],
      ['sh563530', { name: '卫星ETF易方达' }]
    ])
  };
  const { h, c, panel, requests } = await setup({ stocks });
  h.api.window.showQuickPick = () => {
    throw new Error('不能使用编辑器中央选择框');
  };
  try {
    await c.open();
    const state = panel.webview.messages.at(-1);
    assert.equal(state.targetPickerRequest, 1);
    assert.deepEqual(state.targetOptions, [
      { symbol: 'market', label: '沪深大盘' },
      { symbol: 'sh601138', label: '工业富联' },
      { symbol: 'sh563530', label: '卫星ETF易方达' }
    ]);
    panel.webview.receive.fire({ token: c.token, type: 'refreshTargets' });
    assert.equal(requests.length, 0);
    assert.equal(panel.webview.messages.at(-1).targetPickerRequest, 1);
    for (const message of [
      { token: 'wrong', symbol: 'market' },
      { token: c.token, symbol: 'sh600519' },
      { token: c.token, symbol: 'hk00700' },
      { token: c.token, symbol: { code: 'market' } }
    ])
      panel.webview.receive.fire({ type: 'selectTarget', ...message });
    await tick();
    assert.equal(requests.length, 0);
    panel.webview.receive.fire({ token: c.token, type: 'selectTarget', symbol: 'sh601138' });
    await tick();
    assert.equal(c.target, 'sh601138');
    assert.equal(requests.length, 1);
    panel.webview.receive.fire({ token: c.token, type: 'selectTarget', symbol: 'sh601138' });
    await tick();
    assert.equal(requests.length, 1);
    panel.webview.receive.fire({ token: c.token, type: 'selectTarget', symbol: 'market' });
    await tick();
    assert.equal(c.target, 'market');
    assert.equal(requests.length, 2);
    panel.webview.receive.fire({ token: c.token, type: 'selectTarget', symbol: 'sh601138' });
    await tick();
    assert.equal(c.target, 'sh601138');
    assert.equal(requests.length, 2);
    assert.match(c.status, /已恢复历史/);
    c.setHidden(true);
    panel.webview.receive.fire({ token: c.token, type: 'selectTarget', symbol: 'market' });
    await tick();
    assert.equal(requests.length, 2);
  } finally {
    c.dispose();
  }
});

test('从图表打开非自选标的仍保留当前选项，名单随自选更新且不暴露其他设置', async () => {
  const stocks = { config: { symbols: [], otherSetting: 'private-value' }, quotes: new Map() };
  const { c, panel } = await setup({ stocks });
  try {
    await c.open('sh600519');
    assert.deepEqual(
      c.targetOptions().map((item) => item.symbol),
      ['market', 'sh600519']
    );
    stocks.config.symbols.push('sh601138');
    stocks.quotes.set('sh601138', { name: '工业富联', privateValue: 'must-not-send' });
    panel.webview.receive.fire({ token: c.token, type: 'refreshTargets' });
    const options = panel.webview.messages.at(-1).targetOptions;
    assert.deepEqual(
      options.map((item) => item.symbol),
      ['market', 'sh601138', 'sh600519']
    );
    assert.doesNotMatch(JSON.stringify(options), /private-value|must-not-send/);
  } finally {
    c.dispose();
  }
});

test('行情不可用不计费；重复点击不并发；切换标的阻止旧结果覆盖', async () => {
  let resolve,
    calls = 0;
  const { c } = await setup({
    collect: async () => {
      if (!calls++) throw new Error('暂无可用行情');
      return sample();
    },
    request: (args) =>
      new Promise((r) => {
        resolve = () => {
          args.onDelta('旧结果');
          r('旧结果');
        };
      })
  });
  try {
    await c.open('sh600519');
    assert.match(c.status, /暂无/);
    assert.equal(c.busy, false);
    const pending = c.analyze();
    await tick();
    assert.equal(c.busy, true);
    await c.analyze();
    assert.equal(calls, 2);
    c.clear();
    c.target = 'sh510300';
    resolve();
    await pending;
    assert.equal(c.messages.length, 0);
    assert.equal(c.history.length, 0);
    assert.equal(c.target, 'sh510300');
  } finally {
    c.dispose();
  }
});
test('老板键取消流和清空HTML，拒绝旧页面消息；恢复不自动请求', async () => {
  let finish,
    signal,
    requests = 0;
  const { c, panel } = await setup({
    request: (args) => {
      signal = args.signal;
      requests++;
      return new Promise((resolve) => {
        finish = () => {
          args.onDelta('迟到');
          resolve('迟到');
        };
      });
    }
  });
  try {
    const pending = c.open('market');
    await tick();
    assert.equal(requests, 1);
    c.setHidden(true);
    assert.equal(signal.aborted, true);
    assert.equal(panel.webview.html, '');
    panel.webview.receive.fire({ type: 'analyze', token: c.token });
    finish();
    await pending;
    assert.equal(c.messages.length, 0);
    assert.equal(c.history.length, 0);
    c.setHidden(false);
    assert.equal(requests, 1);
    assert.match(panel.webview.html, /AI 分析/);
  } finally {
    c.dispose();
  }
});
test('更换接口不能使用旧Key，工作区无法覆盖全局AI地址', async () => {
  let config = { ...configuration };
  const { h, c, requests } = await setup({ config: () => config });
  try {
    config = { ...config, url: 'https://other.example/v1' };
    await c.open('sh600519');
    assert.equal(requests.length, 0);
    await c.saveKey('replacement', config.url);
    assert.equal(h.secrets.get(secretId(config.url)), 'replacement');
    assert.equal(h.values.size, 0);
    await c.clearKey();
    assert.equal(h.secrets.has(secretId(config.url)), false);
    h.api.workspace.getConfiguration = () => ({
      inspect: (key) => ({
        globalValue: key.endsWith('baseUrl') ? configuration.url : configuration.model,
        workspaceValue: 'https://attacker.example'
      })
    });
    const { readConfig } = h.load('../dist/features/ai/controller.js');
    assert.deepEqual(readConfig(), configuration);
  } finally {
    c.dispose();
  }
});
test('请求失败保留可重试状态，不把不完整回答标为成功', async () => {
  let fail = false;
  const { c } = await setup({
    request: async (args) => {
      if (fail) {
        args.onDelta('不完整');
        throw new Error('AI 响应中断');
      }
      return '完成';
    }
  });
  try {
    await c.open('sh600519');
    fail = true;
    await c.analyze('追问');
    assert.equal(c.busy, false);
    assert.equal(c.history.length, 2);
    assert.match(c.status, /中断/);
    assert.equal(c.messages.at(-1).state, 'error');
    assert.match(c.messages.at(-1).notice, /中断/);
    assert.equal(c.progressTimer, null);
  } finally {
    c.dispose();
  }
});

test('首次分析中断后可继续追问，带原行情与明确标记的部分正文，不自动重试', async () => {
  const requests = [];
  let collects = 0;
  const { c, panel } = await setup({
    collect: async () => {
      collects++;
      return sample();
    },
    request: async (args) => {
      requests.push(args);
      if (requests.length === 1) {
        args.onDelta('已收到的分析，条件尚未');
        throw new Error('AI 回复中途停了');
      }
      return '补全后的分析';
    }
  });
  try {
    await c.open('sh600519');
    assert.equal(c.busy, false);
    assert.equal(c.history.length, 0);
    assert.equal(requests.length, 1);
    assert.equal(c.messages.at(-1).state, 'error');
    assert.equal(c.messages.at(-1).content, '已收到的分析，条件尚未');
    assert.equal(panel.webview.messages.at(-1).canAsk, true);
    assert.equal(panel.webview.messages.at(-1).interrupted, true);
    assert.equal(c.pendingTurn, null);
    await c.analyze('继续');
    assert.equal(collects, 1);
    assert.equal(requests.length, 2);
    const sent = requests[1].messages;
    assert.equal(sent[1].content, requests[0].messages[1].content);
    const partial = sent.find((m) => m.role === 'assistant');
    assert.match(partial.content, /已收到的分析.*尚未/);
    assert.match(partial.content, /传输中断.*不完整/);
    assert.match(sent[0].content, /补全未完成/);
    assert.equal(sent.at(-1).content, '继续');
    assert.equal(c.messages.at(-1).state, 'complete');
    assert.equal(c.interruptedHistory, null);
    assert.equal(c.history.length, 4);
    assert.equal(panel.webview.messages.at(-1).interrupted, false);
    await c.analyze('补充风险');
    assert.ok(requests[2].messages.some((m) => m.role === 'user' && m.content === '继续'));
  } finally {
    c.dispose();
  }
});

test('手动停止保留可追问的部分内容，迟到回复不污染下一轮', async () => {
  let callbacks, finish;
  const requests = [];
  const { c, panel } = await setup({
    request: (args) => {
      requests.push(args);
      if (requests.length > 1) return Promise.resolve('完成补全');
      callbacks = args;
      args.onDelta('停止前的正文');
      return new Promise((resolve) => {
        finish = resolve;
      });
    }
  });
  try {
    const pending = c.open('sh600519');
    await tick();
    c.stop();
    assert.equal(callbacks.signal.aborted, true);
    assert.equal(c.busy, false);
    assert.equal(c.messages.at(-1).state, 'stopped');
    assert.equal(panel.webview.messages.at(-1).canAsk, true);
    await c.analyze('继续');
    callbacks.onDelta('迟到内容');
    finish('迟到内容');
    await pending;
    assert.equal(c.messages.at(-1).content, '完成补全');
    assert.equal(c.messages.at(-1).state, 'complete');
    assert.doesNotMatch(JSON.stringify(c.history), /迟到内容/);
    assert.match(requests[1].messages.find((m) => m.role === 'assistant').content, /停止前的正文/);
  } finally {
    c.dispose();
  }
});

test('首次无正文失败不能追问；恢复失败仍保留上下文，未触发摘要时保留完整问答', async () => {
  let partial = false;
  const requests = [];
  const { c, panel } = await setup({
    request: async (args) => {
      requests.push(args);
      if (partial) args.onDelta('部分分析');
      throw new Error('AI 响应中断');
    }
  });
  try {
    await c.open('sh600519');
    assert.equal(panel.webview.messages.at(-1).canAsk, false);
    await c.analyze('继续');
    assert.equal(requests.length, 1);
    partial = true;
    await c.analyze();
    const recovery = c.interruptedHistory;
    partial = false;
    await c.analyze('继续');
    assert.equal(c.interruptedHistory, recovery);
    assert.equal(panel.webview.messages.at(-1).canAsk, true);
    partial = true;
    for (let i = 0; i < 9; i++) await c.analyze('继续');
    const count = requests.length;
    await c.analyze('继续');
    assert.equal(requests.length, count + 1);
    assert.ok(requests.at(-1).messages.length > 10);
    assert.ok(
      requests.at(-1).messages.filter((m) => m.role === 'assistant' && m.content.includes('部分分析')).length >= 9
    );
    assert.doesNotMatch(c.status, /10 轮/);
  } finally {
    c.dispose();
  }
});

test('新分析和切股隔离上下文，老板键隐藏内容并在恢复时保留原对话', async () => {
  let partial = true;
  const requests = [];
  const { c, h, panel } = await setup({
    request: async (args) => {
      requests.push(args);
      if (partial) args.onDelta('旧标的正文');
      throw new Error('AI 响应中断');
    }
  });
  try {
    await c.open('sh600519');
    assert.ok(c.interruptedHistory);
    partial = false;
    await c.analyze();
    assert.equal(c.interruptedHistory, null);
    assert.equal(requests.at(-1).messages.length, 3);
    assert.equal(panel.webview.messages.at(-1).canAsk, false);
    partial = true;
    await c.analyze();
    c.clear();
    assert.equal(c.interruptedHistory, null);
    await c.analyze();
    partial = false;
    await c.open('sh510300');
    assert.equal(c.interruptedHistory, null);
    assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /旧标的正文/);
    partial = true;
    await c.analyze();
    assert.ok(c.interruptedHistory);
    await h.api.workspace.getConfiguration('aShareTurnover').update('ai.model', 'new-model');
    assert.equal(c.interruptedHistory, null);
    assert.equal(c.messages.length, 0);
    assert.equal(c.history.length, 0);
    await c.analyze();
    c.setHidden(true);
    assert.equal(c.interruptedHistory, null);
    c.setHidden(false);
    assert.equal(panel.webview.messages.at(-1).canAsk, true);
  } finally {
    c.dispose();
  }
});

test('重启后恢复正文、快照、中断上下文及草稿，不自动请求或泄露Key', async () => {
  const { c, h, panel } = await setup({
    request: async (args) => {
      args.onDelta('收到部分回复');
      throw new Error('AI 回复中断');
    }
  });
  let restored,
    calls = 0;
  try {
    await c.open('sh600519');
    const id = c.sessionId;
    panel.webview.receive.fire({
      type: 'draft',
      token: c.token,
      sessionRevision: c.sessionRevision,
      text: '继续补全风险'
    });
    await c.saveCurrent();
    c.dispose();
    await c.archive.write;
    restored = new c.constructor(h.context, {
      config: () => configuration,
      request: async (args) => {
        calls++;
        assert.match(args.messages.find((m) => m.role === 'assistant').content, /收到部分回复.*\n\n.*不完整/);
        return '恢复后补全';
      }
    });
    const view = h.api.window.createWebviewPanel('restore', '', 1, {});
    restored.resolveWebviewView(view);
    await restored.ready;
    assert.equal(restored.sessionId, id);
    assert.equal(restored.target, 'sh600519');
    assert.equal(calls, 0);
    assert.equal(view.webview.messages.at(-1).draft, '继续补全风险');
    assert.equal(view.webview.messages.at(-1).canAsk, true);
    assert.deepEqual(restored.snapshot, sample());
    assert.match(restored.status, /自动检查行情/);
    await restored.open('sh600519');
    assert.equal(calls, 0);
    await restored.analyze('继续');
    assert.equal(calls, 1);
    assert.equal(restored.messages.at(-1).content, '恢复后补全');
    assert.doesNotMatch(JSON.stringify([...h.store.values()]), /never-send-to-webview/);
  } finally {
    restored?.dispose();
    c.dispose();
  }
});

test('切回个股恢复该股对话，重新分析另存一段，历史选择和清空真正生效', async () => {
  const { c, h, requests } = await setup();
  try {
    await c.open('sh600519');
    const first = c.sessionId;
    await c.open('sh510300');
    assert.equal(requests.length, 2);
    await c.open('sh600519');
    assert.equal(c.sessionId, first);
    assert.equal(requests.length, 2);
    await c.analyze();
    const second = c.sessionId;
    assert.notEqual(second, first);
    assert.equal(c.archive.read().sessions.length, 3);
    h.api.window.showQuickPick = async () => {
      throw new Error('历史不应使用编辑器中央的选择框');
    };
    await c.showHistory();
    assert.equal(c.historyVisible, true);
    assert.equal(c.historyItems.length, 3);
    await c.openHistory(first);
    assert.equal(c.sessionId, first);
    assert.equal(requests.length, 3);
    assert.equal(c.historyVisible, false);
    c.clear();
    await c.archive.write;
    assert.equal(c.archive.read().sessions.length, 2);
    assert.equal(
      c.archive.read().sessions.some((s) => s.id === first),
      false
    );
    await c.deleteHistory('all');
    assert.deepEqual(c.archive.read().sessions, []);
    assert.equal(c.messages.length, 0);
  } finally {
    c.dispose();
  }
});

test('流式自动保存可在异常关闭后恢复，并拒绝旧页面草稿覆盖新对话', async () => {
  let end;
  const { c, h, panel } = await setup({
    request: (args) => {
      args.onDelta('关闭前的部分');
      return new Promise((resolve) => {
        end = resolve;
      });
    }
  });
  let restored;
  try {
    const pending = c.open('sh600519');
    await tick();
    await c.saveCurrent();
    restored = new c.constructor(h.context, { config: () => configuration, request: async () => '完成' });
    await restored.ready;
    assert.equal(restored.busy, false);
    assert.equal(restored.messages.at(-1).state, 'stopped');
    assert.match(restored.messages.at(-1).notice, /窗口关闭/);
    assert.ok(restored.interruptedHistory);
    const oldRevision = c.sessionRevision;
    c.clear();
    panel.webview.receive.fire({ type: 'draft', token: c.token, sessionRevision: oldRevision, text: '旧页面草稿' });
    assert.equal(c.draft, '');
    end('迟到结果');
    await pending;
    assert.equal(c.messages.length, 0);
  } finally {
    c.dispose();
    restored?.dispose();
  }
});

test('零正文失败、停止、重试均收尾，迟到进度不覆盖新请求', async () => {
  let fail = true,
    finish,
    callbacks;
  const { c, panel } = await setup({
    request: async (args) => {
      if (fail) throw new Error('AI 接口 HTTP 400');
      callbacks = args;
      args.onProgress('reasoning');
      return new Promise((resolve) => {
        finish = resolve;
      });
    }
  });
  try {
    await c.open('sh600519');
    assert.equal(c.busy, false);
    assert.equal(c.messages.at(-1).state, 'error');
    assert.match(c.messages.at(-1).notice, /400/);
    fail = false;
    const pending = c.analyze();
    await tick();
    assert.equal(c.messages.at(-1).phase, 'reasoning');
    assert.match(c.status, /思考/);
    c.stop();
    assert.equal(c.messages.at(-1).state, 'stopped');
    assert.equal(c.progressTimer, null);
    callbacks.onProgress('answering');
    callbacks.onDelta('迟到内容');
    finish('迟到内容');
    await pending;
    assert.equal(c.messages.at(-1).content, '');
    assert.equal(c.history.length, 0);
    assert.match(c.status, /停止/);
    assert.equal(panel.webview.messages.at(-1).busy, false);
  } finally {
    c.dispose();
  }
});

test('连接测试失败更新面板状态，不残留测试中', async () => {
  const { c } = await setup({
    request: async () => {
      throw new Error('AI 接口 HTTP 401');
    }
  });
  try {
    await assert.rejects(c.testConnection(), /401/);
    assert.equal(c.busy, false);
    assert.match(c.status, /401/);
  } finally {
    c.dispose();
  }
});
test('首次请求和后续追问确实包含完整背景，配置未完成时不采集背景', async () => {
  const snapshot = {
    ...sample(),
    market: { amount: 100 },
    sectors: { industry: '测试行业' },
    globalMarkets: { quotes: [{ name: '纳指' }] },
    commodities: { quotes: [{ name: '黄金' }] },
    news: { items: [{ title: '公开快讯' }] }
  };
  let collects = 0;
  const { c, requests } = await setup({
    collect: async () => {
      collects++;
      return snapshot;
    }
  });
  try {
    await c.open('sh600519');
    const content = requests[0].messages[1].content;
    assert.deepEqual(JSON.parse(content.slice(content.indexOf('\n') + 1)), snapshot);
    await c.analyze('结合外围有什么建议？');
    assert.equal(collects, 2);
    assert.equal(requests[1].messages[1].content, content);
    assert.ok(requests[0].maxTokens <= 3000);
  } finally {
    c.dispose();
  }
});
test('行情白名单、交易量单位和技术指标正确；缓存与缺失有说明', async () => {
  const bars = Array.from({ length: 90 }, (_, i) => ({
    time: new Date(Date.UTC(2026, 6, 1 + i)).toISOString().slice(0, 10),
    open: i + 1,
    high: i + 3,
    low: i,
    close: i + 2,
    volume: 100,
    secret: 'must-not-send'
  }));
  const context = new AnalysisContext({
    environment: {
      load: async () => ({
        market: {
          amount: 100,
          amountUnit: '元',
          sameTime: { delta: 10 },
          markets: [{ breadth: { advancing: 100 } }],
          temperature: { score: 61 }
        }
      })
    },
    stocks: { quotes: new Map([['sh600519', { ...sample().quote, holdings: 100, secret: 'must-not-send' }]]) },
    market: {
      snapshot: {
        date: '2026-11-05',
        amount: 100,
        sameTime: { percent: 21, delta: 10 },
        markets: [
          { symbol: 'sh000002', breadth: { advancing: 100, declining: 50, unchanged: 3 }, secret: 'must-not-send' }
        ]
      },
      state: { cached: true },
      temperatureResult: { score: 61, label: '偏热' }
    },
    quoteProvider: {
      load: async () => {
        throw new Error('不可用');
      }
    },
    chartProvider: { load: async () => ({ bars, source: '测试行情', secret: 'must-not-send' }) }
  });
  const data = await context.collect('sh600519');
  assert.equal(data.quote.cached, true);
  assert.equal(data.daily.bars.length, 3);
  assert.equal(data.daily.sample.used, 90);
  assert.equal(data.daily.indicators.MA5, 89);
  assert.equal(data.daily.volumeUnit, '手');
  assert.match(data.notes.join(''), /缓存/);
  assert.doesNotMatch(JSON.stringify(data), /must-not-send|holdings/);
  const market = await context.collect('market');
  assert.equal(market.market.markets[0].breadth.advancing, 100);
  assert.equal(market.market.amountUnit, '元');
  assert.equal(market.market.sameTime.delta, 10);
  assert.equal(market.market.temperature.score, 61);
  await assert.rejects(context.collect('hk00700'), /当前 AI 分析支持/);
  const empty = new AnalysisContext({
    environment: { load: async () => ({}) },
    quoteProvider: { load: async () => ({ quotes: new Map() }) },
    chartProvider: {
      load: async () => {
        throw new Error();
      }
    }
  });
  await assert.rejects(empty.collect('sh600519'), /暂无可用行情/);
});
