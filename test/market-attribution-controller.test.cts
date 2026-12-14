const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');
const settle = () => new Promise((resolve) => setImmediate(resolve));
const at = (time, date = '2026-12-01') => Date.parse(date + 'T' + time + '+08:00');
const index = 'sh000300',
  other = 'sh000001',
  member = 'sh600036';

function group(name, stocks) {
  return {
    name,
    stocks,
    count: stocks.length,
    points: stocks.reduce((s, x) => s + x.points, 0),
    weightPercent: stocks.reduce((s, x) => s + x.weightPercent, 0)
  };
}
function snapshot(index, time, move = 4, rate = 2, points = 1) {
  const stocks = [{ symbol: member, name: '招商银行', quoteTime: time, weightPercent: 5, changePercent: rate, points }];
  return {
    index,
    indexName: index === other ? '上证指数' : '沪深300',
    period: 'day',
    tradeDate: new Date(time + 8 * 3600000).toISOString().slice(0, 10),
    asOf: time,
    fromTime: null,
    indexPrice: 4000 + move,
    indexPoints: move,
    indexPercent: move / 40,
    weightDate: '2026-10-30',
    weightSource: '中证',
    quoteSource: '行情',
    estimated: true,
    coverageWeightPercent: 5,
    coverageCount: 1,
    totalCount: 300,
    calculatedPoints: points,
    residualPoints: move - points,
    groups: [group('银行', stocks)],
    concepts: [group('沪股通', stocks), group('红利', stocks)],
    availablePeriods: { day: true, '5m': false, '30m': false },
    note: ''
  };
}
function source() {
  const requests = [];
  return {
    requests,
    load: (index, signal, query) =>
      new Promise((resolve, reject) => {
        requests.push({ index, signal, query, resolve, reject });
      })
  };
}
function controller(closedDates = []) {
  const mock = harness(),
    commands = [],
    messages = [],
    provider = source();
  mock.api.commands = {
    executeCommand: async (...args) => {
      commands.push(args);
    }
  };
  const { AttributionController } = mock.load('../dist/features/sectors/attribution-controller');
  const clock = { time: at('10:00:00') };
  const c = new AttributionController(
    () => new Date(clock.time),
    (m) => messages.push(m),
    provider,
    () => closedDates
  );
  return { c, clock, messages, commands, requests: provider.requests };
}
const selection = (requestId, period = 'day', code = index, force = false) => ({
  index: code,
  period,
  requestId,
  force
});

test('5/30分钟使用对应基线、成分复合收益和点数差，同股的多个概念不叠加到总贡献', () => {
  const { intervalAttribution } = harness().load('../dist/features/sectors/attribution-controller');
  const latest = snapshot(index, at('10:30:00'), 10, 5, 9);
  for (const [period, start] of [
    ['5m', '10:25:00'],
    ['30m', '10:00:00']
  ]) {
    const previous = snapshot(index, at(start), 4, 2, 3);
    const result = intervalAttribution(latest, previous, period);
    assert.equal(result.fromTime, previous.asOf);
    assert.equal(result.asOf, latest.asOf);
    assert.equal(result.indexPoints, 6);
    assert.ok(Math.abs(result.indexPercent - (100 * 6) / 4004) < 1e-10);
    assert.ok(Math.abs(result.groups[0].stocks[0].changePercent - (105 / 102 - 1) * 100) < 1e-10);
    assert.equal(result.coverageCount, 1);
    assert.equal(result.coverageWeightPercent, 5);
    assert.deepEqual(
      result.concepts.map((x) => x.points),
      [6, 6]
    );
    assert.equal(result.calculatedPoints, 6);
    assert.equal(result.residualPoints, 0);
  }
});

test('拒绝跨午间、跨日或异权重基准；缺基线、缺时间戳、未更新或参考权重变化的成分不伪造区间行情', () => {
  const { intervalAttribution: interval } = harness().load('../dist/features/sectors/attribution-controller');
  const latest = snapshot(index, at('10:30:00'), 10, 5, 9);
  const before = snapshot(index, at('10:25:00'), 4, 2, 3);
  for (const old of [
    { ...before, tradeDate: '2026-11-30' },
    { ...before, index: other },
    { ...before, weightDate: '2026-09-30' },
    { ...before, weightSource: '其他来源' },
    { ...before, indexPrice: 4100 },
    { ...before, asOf: at('10:20:00') }
  ])
    assert.equal(interval(latest, old, '5m'), undefined);
  assert.equal(interval(snapshot(index, at('13:00:00')), snapshot(index, at('11:30:00')), '30m'), undefined);
  assert.equal(interval(latest, snapshot(index, at('10:25:00', '2026-11-30')), '5m'), undefined);
  const cohort = (base, rows) => ({ ...base, groups: [group('银行', rows)], concepts: [] });
  const first = before.groups[0].stocks[0],
    last = latest.groups[0].stocks[0];
  const rows = [
    last,
    { ...last, symbol: 'sh600001', quoteTime: first.quoteTime },
    { ...last, symbol: 'sh600002', quoteTime: undefined },
    { ...last, symbol: 'sh600003' },
    { ...last, symbol: 'sh600004' }
  ];
  const oldRows = [
    first,
    ...rows.slice(1, 3).map((s) => ({ ...first, symbol: s.symbol })),
    { ...first, symbol: 'sh600003', weightPercent: 7 }
  ];
  const partial = interval(cohort(latest, rows), cohort(before, oldRows), '5m');
  assert.deepEqual(
    partial.groups[0].stocks.map((s) => s.symbol),
    [member]
  );
  assert.equal(partial.coverageWeightPercent, 5);
  assert.equal(partial.coverageCount, 1);
  assert.equal(interval(cohort(latest, rows.slice(1)), cohort(before, oldRows), '5m'), undefined);
});

test('切换指数取消旧请求，忽略迟到响应，只允许打开当前展示内的成分、解读当前快照', async () => {
  const { c, clock, messages, commands, requests } = controller();
  try {
    c.request(selection(1));
    c.request(selection(2, 'day', other));
    assert.equal(requests[0].signal.aborted, true);
    const current = snapshot(other, clock.time);
    requests[1].resolve(current);
    await c.inflight;
    requests[0].resolve(snapshot(index, clock.time));
    await settle();
    assert.deepEqual(
      messages.filter((m) => m.status === 'ready').map((m) => m.index),
      [other]
    );
    c.openStock('outside');
    c.openStock('sh600005');
    c.openStock(member);
    c.analyze();
    assert.deepEqual(
      commands.map((cmd) => cmd[0].split('.').at(-1)),
      ['openChart', 'attribution']
    );
    assert.equal(commands[0][1], member);
    assert.equal(commands[1][1], messages.at(-1).data);
    c.request(selection(3, '5m', other));
    assert.equal(messages.at(-1).status, 'error');
    assert.equal(messages.at(-1).resetPeriod, true);
    assert.deepEqual(messages.at(-1).availablePeriods, { day: true, '5m': false, '30m': false });
    c.openStock(member);
    c.analyze();
    assert.equal(commands.length, 2);
    c.leave();
    c.analyze();
    c.openStock(member);
    assert.equal(commands.length, 2);
  } finally {
    c.dispose();
  }
});

test('低覆盖和概念缺口按5/30分钟实际匹配成分统计，区间两端最多容许一分钟报价偏差', async () => {
  const mock = harness();
  const { calculateIndexAttribution } = mock.load('../dist/features/sectors/index-attribution');
  const { intervalAttribution } = mock.load('../dist/features/sectors/attribution-controller');
  const symbols = [member, 'sh600005', 'sh600006', 'sh600007'];
  const reference = {
    membershipDate: '2026-11-30',
    weightDate: '2026-10-30',
    totalCount: 10,
    excludedBCount: 0,
    weights: new Map(symbols.map((symbol, i) => [symbol, [10, 20, 15, 20][i]]))
  };
  function sample(time, lags, price) {
    const quotes = new Map([
      [index, { symbol: index, name: '沪深300', price: 4000 + price, previousClose: 4000, timestamp: time }]
    ]);
    for (const [i, symbol] of symbols.entries()) {
      quotes.set(symbol, {
        symbol,
        name: symbol,
        price,
        previousClose: 100,
        industry: '银行',
        timestamp: time - lags[i],
        // 已确认无标签与数据源缺失标签代表不同口径。
        concepts: i === 1 ? [] : undefined
      });
    }
    return calculateIndexAttribution(index, reference, quotes);
  }
  const latest = sample(at('10:30:00'), [0, 0, 0, 60_001], 103);
  assert.equal(latest.coverageWeightPercent, 65);
  assert.deepEqual(latest.missingConceptSymbols, [symbols[0], symbols[2], symbols[3]]);
  const baseline5 = sample(at('10:25:00'), [0, 60_001, 0, 0], 102);
  const baseline30 = sample(at('10:00:00'), [0, 60_000, 60_001, 0], 101);
  const { c, clock, requests, messages } = controller();
  try {
    c.request(selection(1));
    for (const value of [baseline30, baseline5, latest]) {
      clock.time = value.asOf;
      c.tick();
      requests.at(-1).resolve(value);
      await c.inflight;
    }
    const day = messages.at(-1).data;
    assert.equal(day.missingConceptCount, 3);
    assert.match(day.note, /65\.00%/);
    for (const [id, period, baseline, expectedWeight, missing] of [
      [2, '5m', baseline5, 25, [symbols[0], symbols[2]]],
      [3, '30m', baseline30, 30, [symbols[0]]]
    ]) {
      const result = intervalAttribution(latest, baseline, period);
      assert.equal(result.coverageCount, 2);
      assert.equal(result.coverageWeightPercent, expectedWeight);
      assert.deepEqual(result.missingConceptSymbols, missing);
      c.request(selection(id, period));
      const display = messages.at(-1).data;
      assert.equal(display.period, period);
      assert.equal(display.missingConceptCount, missing.length);
      assert.equal(display.missingConceptSymbols, undefined);
      assert.ok(display.note.includes(expectedWeight.toFixed(2) + '%'));
      assert.match(display.note, new RegExp('有\\s*' + missing.length + '\\s*只'));
      assert.doesNotMatch(display.note, /65(?:\.00)?%|有\s*3\s*只/);
      assert.match(display.note, /一分钟|1\s*分钟/);
    }
  } finally {
    c.dispose();
  }
});

test('最近的实际样本决定可选周期，盘内自动刷新间隔一分钟，切换区间读取历史并保留各自起止时间', async () => {
  const { c, clock, messages, requests } = controller();
  try {
    c.request(selection(1));
    requests[0].resolve(snapshot(index, clock.time));
    await c.inflight;
    assert.deepEqual(messages.at(-1).data.availablePeriods, { day: true, '5m': false, '30m': false });
    clock.time += 59_999;
    c.tick();
    assert.equal(requests.length, 1);
    for (const [i, time] of ['10:01:00', '10:05:00', '10:30:00', '10:35:00'].entries()) {
      clock.time = at(time);
      c.tick();
      c.tick();
      assert.equal(requests.length, i + 2);
      requests.at(-1).resolve(snapshot(index, clock.time, i + 5, i + 3, i + 2));
      await c.inflight;
    }
    assert.deepEqual(messages.at(-1).data.availablePeriods, { day: true, '5m': true, '30m': true });
    for (const [id, period, baseline] of [
      [2, '5m', '10:30:00'],
      [3, '30m', '10:05:00']
    ]) {
      c.request(selection(id, period));
      assert.equal(requests.length, 5);
      const { data } = messages.at(-1);
      assert.equal(data.period, period);
      assert.equal(data.fromTime, at(baseline));
      assert.equal(data.asOf, at('10:35:00'));
    }
    for (const time of [at('12:00:00'), at('15:00:00'), at('09:20:00', '2026-12-02'), at('10:00:00', '2026-12-05')]) {
      clock.time = time;
      c.tick();
    }
    clock.time = at('10:00:00', '2026-12-02');
    c.tick(['2026-12-02']);
    c.leave();
    c.tick();
    assert.equal(requests.length, 5);
  } finally {
    c.dispose();
  }
});

test('手动刷新支持盘外显式请求，成功或失败后十秒内不重复请求', async () => {
  for (const fail of [false, true]) {
    const { c, clock, requests } = controller();
    try {
      clock.time = at('19:00:00');
      c.request(selection(1));
      if (fail) requests[0].reject(new Error('模拟超时'));
      else requests[0].resolve(snapshot(index, at('15:00:00')));
      await c.inflight;
      clock.time += 9_999;
      c.request(selection(2, 'day', index, true));
      assert.equal(requests.length, 1);
      clock.time++;
      c.request(selection(3, 'day', index, true));
      assert.equal(requests.length, 2);
      requests[1].resolve(snapshot(index, at('15:00:00')));
      await c.inflight;
    } finally {
      c.dispose();
    }
  }
});

test('交易时段连续手动刷新也能保住近30分钟的实际样本', async () => {
  const { c, clock, requests, messages } = controller();
  try {
    const start = at('10:00:00');
    for (let i = 0; i <= 180; i++) {
      clock.time = start + i * 10_000;
      c.request(selection(i + 1, 'day', index, true));
      assert.equal(requests.length, i + 1);
      requests[i].resolve(snapshot(index, clock.time, 4 + i / 10, 2 + i / 100, 1 + i / 100));
      await c.inflight;
    }
    c.request(selection(182, '30m'));
    const message = messages.at(-1);
    assert.equal(message.status, 'ready');
    assert.equal(message.data.period, '30m');
    assert.equal(message.data.asOf, start + 30 * 60_000);
    assert.ok(message.data.fromTime >= start && message.data.fromTime < start + 60_000);
  } finally {
    c.dispose();
  }
});

test('盘中已有刷新时只在15:01确认一次，15:00及15:02均不自动请求', async () => {
  const { c, clock, requests } = controller();
  try {
    clock.time = at('14:59:00');
    c.request(selection(1));
    requests[0].resolve(snapshot(index, clock.time));
    await c.inflight;
    clock.time = at('15:00:00');
    c.tick();
    assert.equal(requests.length, 1);
    clock.time = at('15:01:00');
    c.tick();
    c.tick();
    assert.equal(requests.length, 2);
    requests[1].resolve(snapshot(index, at('15:00:00')));
    await c.inflight;
    for (const time of ['15:01:59', '15:02:00', '16:00:00']) {
      clock.time = at(time);
      c.tick();
    }
    assert.equal(requests.length, 2);
  } finally {
    c.dispose();
  }
});

test('上证备用口径在页面和 AI 均标注，官方源恢复时不能跨来源计算 5 分钟贡献', async () => {
  const { c, clock, requests, messages, commands } = controller();
  const warning = '按沪市 A 股发行股本和昨收估算板块贡献';
  try {
    c.request(selection(1, 'day', other));
    requests[0].resolve({
      ...snapshot(other, clock.time),
      referenceWarning: warning,
      weightSource: '备用估算',
      note: '仅覆盖 A 股'
    });
    await c.inflight;
    const displayed = messages.at(-1).data;
    assert.equal(displayed.freshnessWarning, warning);
    assert.match(displayed.note, /盘中快照.*仅覆盖 A 股/);
    c.analyze();
    assert.equal(commands.at(-1)[1].freshnessWarning, warning);
    clock.time += 300_000;
    c.tick();
    requests.at(-1).resolve(snapshot(other, clock.time));
    await c.inflight;
    const recovered = messages.at(-1).data;
    assert.equal(recovered.freshnessWarning, undefined);
    assert.equal(recovered.availablePeriods['5m'], false);
  } finally {
    c.dispose();
  }
});

test('收盘前最后一笔行情跨过15:00仍标记盘中快照，指数先到收盘时逐只核对成分，AI得到相同警示', async () => {
  const { c, clock, requests, messages, commands } = controller();
  try {
    clock.time = at('14:59:40');
    c.request(selection(1));
    requests[0].resolve(snapshot(index, clock.time));
    await c.inflight;
    assert.equal(messages.at(-1).data.freshnessWarning, undefined);
    assert.match(messages.at(-1).data.note, /盘中快照，待当日收盘确认/);
    clock.time = at('15:00:05');
    c.request(selection(2)); // 复用未满一分钟的缓存也需重新判断收盘状态。
    assert.equal(requests.length, 1);
    const cached = messages.at(-1).data;
    assert.equal(cached.asOf, at('14:59:40'));
    assert.match(cached.freshnessWarning, /14:59:40.*盘中快照.*尚未确认.*收盘/);
    assert.ok(cached.note.startsWith(cached.freshnessWarning));
    c.analyze();
    assert.equal(commands.at(-1)[1].freshnessWarning, cached.freshnessWarning);
    clock.time = at('15:01:00');
    c.tick();
    const close = snapshot(index, at('15:00:00'));
    const stocks = Array.from({ length: 11 }, (_, i) => ({
      ...close.groups[0].stocks[0],
      symbol: 'sh' + (600000 + i),
      quoteTime: i === 10 ? at('14:59:59') : close.asOf,
      points: i === 10 ? 0.1 : 1
    }));
    requests.at(-1).resolve({ ...close, coverageCount: stocks.length, groups: [group('银行', stocks)] });
    await c.inflight;
    const mixed = messages.at(-1).data;
    assert.equal(mixed.groups[0].stocks.length, 10);
    assert.match(mixed.freshnessWarning, /有 1 只.*15:00.*收盘贡献仍待确认/);
    clock.time += 10_000;
    c.request(selection(3, 'day', index, true));
    requests.at(-1).resolve(close);
    await c.inflight;
    assert.equal(messages.at(-1).data.freshnessWarning, undefined);
  } finally {
    c.dispose();
  }
});

test('盘前和休市时按周末、内置假期及自定义休市回溯最近交易日，分别标明过期日期和未收盘报价', async () => {
  const cases = [
    [at('09:10:00', '2026-12-02'), [], at('11:30:00', '2026-12-01'), /11:30:00.*盘中快照.*尚未确认/],
    [at('09:10:00', '2026-12-02'), [], at('15:00:00', '2026-11-30'), /已过期.*2026-11-30.*最近交易日为 2026-12-01/],
    [
      at('12:00:00', '2026-12-05'),
      ['2026-12-04'],
      at('15:00:00', '2026-12-02'),
      /已过期.*2026-12-02.*最近交易日为 2026-12-03/
    ],
    [at('09:10:00', '2026-12-07'), ['2026-12-04'], at('15:00:00', '2026-12-03'), undefined],
    [at('12:00:00', '2026-10-03'), [], at('15:00:00', '2026-09-30'), undefined]
  ];
  for (const [now, calendar, asOf, warning] of cases) {
    const { c, clock, requests, messages } = controller(calendar);
    try {
      clock.time = now;
      c.request(selection(1));
      requests[0].resolve(snapshot(index, asOf));
      await c.inflight;
      const data = messages.at(-1).data;
      assert.equal(data.asOf, asOf);
      if (warning) assert.match(data.freshnessWarning, warning);
      else assert.equal(data.freshnessWarning, undefined);
    } finally {
      c.dispose();
    }
  }
});

test('收盘确认或隔日查询失败时，保留旧图的错误状态同时标明原行情收盘缺口或过期日期', async () => {
  const { c, clock, requests, messages } = controller();
  try {
    clock.time = at('14:59:30');
    c.request(selection(1));
    requests[0].resolve(snapshot(index, clock.time));
    await c.inflight;
    clock.time = at('15:01:00');
    c.tick();
    requests[1].reject(new Error('收盘请求超时'));
    await c.inflight;
    assert.match(messages.at(-1).message, /收盘请求超时.*14:59:30.*盘中快照.*尚未确认/);
    clock.time = at('09:10:00', '2026-12-03');
    c.request(selection(2, 'day', index, true));
    requests[2].reject(new Error('请求失败'));
    await c.inflight;
    assert.match(messages.at(-1).message, /请求失败.*已过期.*2026-12-01.*最近交易日为 2026-12-02/);
  } finally {
    c.dispose();
  }
});

test('自动刷新期间和失败时旧快照不可用于 AI 或跳股，行情源回退时不能让最新行情倒退', async () => {
  const { c, clock, requests, messages, commands } = controller();
  try {
    const firstTime = clock.time;
    c.request(selection(1));
    requests[0].resolve(snapshot(index, firstTime));
    await c.inflight;
    clock.time += 60_000;
    c.tick();
    c.analyze();
    c.openStock(member);
    assert.equal(commands.length, 0);
    requests[1].reject(new Error('模拟断线'));
    await c.inflight;
    assert.equal(messages.at(-1).status, 'error');
    c.request(selection(2, 'day', index, true));
    assert.equal(requests.length, 2);
    assert.equal(messages.at(-1).status, 'error');
    assert.match(messages.at(-1).message, /模拟断线/);
    c.analyze();
    c.openStock(member);
    assert.equal(commands.length, 0);
    for (const earlier of [firstTime - 60_000, at('15:00:00', '2026-11-30')]) {
      clock.time += 60_000;
      c.tick();
      requests.at(-1).resolve(snapshot(index, earlier));
      await c.inflight;
    }
    assert.ok(messages.filter((m) => m.status === 'ready').every((m) => m.data.asOf >= firstTime));
    clock.time += 60_000;
    c.tick();
    requests.at(-1).resolve(snapshot(index, clock.time));
    await c.inflight;
    c.request(selection(3, 'day', index, true));
    assert.equal(messages.at(-1).status, 'ready');
    assert.equal(messages.at(-1).data.asOf, clock.time);
  } finally {
    c.dispose();
  }
});

test('进入归因取消板块在途加载，退出保留原列表页、排序及搜索词，迟到响应不覆盖页面', async () => {
  const mock = harness(),
    boardSource = source(),
    attributionSource = source();
  const { SectorBoard } = mock.load('../dist/features/sectors/board');
  const owner = {
    context: mock.context,
    now: () => new Date(at('10:00:00')),
    hidden: false,
    enabled: true,
    category: 'industry',
    direction: 'gainers',
    closedDates: ['2026-11-30']
  };
  const board = new SectorBoard(owner, boardSource, { load: async () => [] }, attributionSource);
  const page = { view: 'table', page: 3, sort: 'volume', direction: 'gainers', search: '半导体', mapSort: 'amount' };
  const receive = (action, value) => board.receive({ token: board.token, action, value });
  try {
    board.open();
    await receive('ready');
    const panel = mock.panels[0],
      list = { rows: [], total: 100, category: 'industry', source: 'mock', fetchedAt: owner.now().getTime() };
    boardSource.requests[0].resolve(list);
    await board.inflight;
    await board.receive({ token: 'invalid', action: 'attribution', value: selection(1) });
    await receive('attribution', { ...selection(1), index: 'untrusted' });
    await receive('attribution', { ...selection(1), period: 'foreign' });
    await receive('attribution', { ...selection(1), requestId: NaN });
    assert.equal(attributionSource.requests.length, 0);
    await receive('query', page);
    await receive('attribution', selection(1));
    assert.deepEqual(attributionSource.requests[0].query, ['2026-11-30']);
    assert.equal(boardSource.requests[1].signal.aborted, true);
    const cutoff = panel.webview.messages.length;
    boardSource.requests[1].resolve({ ...list, total: 777 });
    await settle();
    assert.ok(panel.webview.messages.slice(cutoff).every((m) => m.type !== 'state'));
    await receive('query', { ...page, page: 1, search: '' });
    assert.equal(boardSource.requests.length, 2);
    await receive('attribution-leave');
    assert.equal(attributionSource.requests[0].signal.aborted, true);
    await receive('query', page); // Webview 返回原视图时重发当前页查询。
    assert.deepEqual(boardSource.requests.at(-1).query, page);
    boardSource.requests.at(-1).resolve(list);
    await board.inflight;
    attributionSource.requests[0].resolve(snapshot(index, at('10:00:00')));
    await settle();
    const state = panel.webview.messages.filter((m) => m.type === 'state').at(-1);
    assert.deepEqual(state.query, page);
    assert.equal(state.data.total, 100);
    assert.ok(panel.webview.messages.every((m) => m.type !== 'attribution' || m.status !== 'ready'));
    owner.closedDates = ['2026-12-02'];
    await receive('attribution', selection(2));
    assert.deepEqual(attributionSource.requests[1].query, ['2026-12-02']);
  } finally {
    board.dispose();
  }
});

test('在归因页修改板块设置后同步新排序，关闭功能取消归因并以新面板重开列表', async () => {
  const mock = harness();
  const { SectorsController } = mock.load('../dist/features/sectors/controller');
  const { SectorBoard } = mock.load('../dist/features/sectors/board');
  const owner = new SectorsController(mock.context, { now: () => new Date(at('17:00:00')) });
  const list = { rows: [], total: 100, source: 'test', fetchedAt: owner.now().getTime() };
  const attribution = source();
  owner.board.dispose();
  const board = (owner.board = new SectorBoard(
    owner,
    { load: async () => list },
    { load: async () => [] },
    attribution
  ));
  const config = mock.api.workspace.getConfiguration('aShareTurnover');
  const send = (action, value, queryId) => board.receive({ action, value, queryId, token: board.token });
  const query = { view: 'table', page: 2, sort: 'amount', search: '银行', mapSort: 'amount' };
  try {
    board.open();
    await send('ready');
    await board.inflight;
    await send('query', query, 1);
    await board.inflight;
    await send('attribution', selection(1));
    await config.update('sectors.direction', 'losers');
    await send('attribution-leave');
    await send('query', query, 2);
    await board.inflight;
    const panel = mock.panels[0];
    const state = panel.webview.messages.filter((m) => m.type === 'state').at(-1);
    assert.equal(state.queryId, 2);
    assert.equal(state.configRevision, 1);
    assert.deepEqual(state.query, { ...query, direction: 'losers', sort: 'percent', page: 1 });
    await send('attribution', selection(2));
    const beforeReload = attribution.requests.at(-1);
    await send('ready'); // VS Code 可在同一面板内重载 Webview。
    await board.inflight;
    assert.equal(beforeReload.signal.aborted, true);
    const reload = panel.webview.messages.filter((m) => m.type === 'state').at(-1);
    assert.equal(reload.queryId, 0);
    assert.equal(reload.query.view, 'table');
    assert.equal(reload.query.search, '');
    await send('query', query, 1);
    await board.inflight;
    assert.equal(panel.webview.messages.filter((m) => m.type === 'state').at(-1).queryId, 1);
    await send('attribution', selection(1));
    const pending = attribution.requests.at(-1);
    const token = board.token;
    await config.update('sectors.enabled', false);
    assert.equal(panel.disposed, true);
    assert.equal(pending.signal.aborted, true);
    board.open();
    assert.equal(mock.panels.length, 1);
    await config.update('sectors.enabled', true);
    board.open();
    await send('ready');
    await board.inflight;
    assert.notEqual(board.token, token);
    await board.receive({ token, action: 'attribution', value: selection(3) });
    const restored = mock.panels[1].webview.messages.filter((m) => m.type === 'state').at(-1);
    assert.equal(restored.query.view, 'table');
    assert.equal(restored.query.page, 1);
    assert.equal(restored.query.sort, 'percent');
    assert.equal(restored.direction, 'losers');
    assert.equal(board.attribution.active, false);
  } finally {
    owner.dispose();
  }
});
