'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');
const manifest = require('../package.json');
test('同步在后台运行，设置页不再提供同步分类，旧入口不能触发登录或修改持仓同步', async () => {
  const commands = [];
  const { h, c, panel, send } = setup({}, (api) => {
    api.commands = {
      executeCommand: async (id) => {
        commands.push(id);
      }
    };
  });
  try {
    assert.equal(
      c.model().some((g) => g.id === 'sync'),
      false
    );
    assert.doesNotMatch(JSON.stringify(c.model()), /sync\.fundHoldings|sync\.manage|sync\.showData/);
    c.open('sync');
    assert.notEqual(panel.webview.messages.at(-1).category, 'sync');
    for (const message of [
      { type: 'save', key: 'sync.fundHoldings', value: false },
      { type: 'reset', key: 'sync.fundHoldings' },
      { type: 'action', action: 'sync.manage' },
      { type: 'action', action: 'sync.showData' }
    ]) {
      await send(message);
      assert.equal(panel.webview.messages.at(-1).ok, false);
    }
    assert.equal(h.values.has('aShareTurnover.sync.fundHoldings'), false);
    assert.deepEqual(commands, []);
  } finally {
    c.dispose();
  }
});
function setup(options = {}, configureApi = (_api) => {}) {
  const h = harness();
  configureApi(h.api);
  const { SettingsController, validate, GROUPS } = h.load('../dist/features/settings/controller.js');
  const c = new SettingsController(h.context, options);
  c.open();
  const panel = h.panels[0];
  const token = panel.webview.html.match(/data-token="([a-f0-9]+)"/)[1];
  const send = async (message) => {
    panel.webview.receive.fire({ token, ...message });
    await c.queue;
  };
  return { h, c, panel, send, validate, GROUPS };
}
test('设置页覆盖常用配置，复用标签，真实保存并响应外部修改', async () => {
  const { h, c, panel, send, GROUPS } = setup();
  try {
    assert.deepEqual(
      GROUPS.flatMap((g) => g.keys)
        .filter((k) => !['stocks.hkStatusBarVisibleUI', 'stocks.usStatusBarVisibleUI'].includes(k))
        .sort(),
      Object.keys(manifest.contributes.configuration.properties)
        .map((k) => k.replace('aShareTurnover.', ''))
        .filter((k) => ![
          'news.enabled',
          'sync.fundHoldings',
          'stocks.hkStatusBarLastMode',
          'stocks.usStatusBarLastMode'
        ].includes(k)) // 高级设置和内部恢复模式不单独显示在插件设置页。
        .sort()
    );
    c.open();
    assert.equal(h.panels.length, 1);
    assert.equal(panel.revealCalls, 1);
    await send({ type: 'save', key: 'news.refreshIntervalSeconds', value: 60 });
    assert.equal(h.values.get('aShareTurnover.news.refreshIntervalSeconds'), 60);
    await send({ type: 'save', key: 'reminders.categories', value: ['fed', 'cpi'] });
    assert.deepEqual(h.values.get('aShareTurnover.reminders.categories'), ['fed', 'cpi']);
    await send({ type: 'reset', key: 'news.refreshIntervalSeconds' });
    assert.equal(h.values.get('aShareTurnover.news.refreshIntervalSeconds'), 30);
    await h.api.workspace.getConfiguration('aShareTurnover').update('sectors.category', 'concept');
    assert.equal(
      panel.webview.messages.at(-1).groups[0].fields.find((f) => f.key === 'sectors.category').value,
      'concept'
    );
  } finally {
    c.dispose();
  }
});

test('设置和菜单不再提供自选总开关，保留用户的旧配置', async () => {
  const { h, c, panel, send } = setup();
  h.values.set('aShareTurnover.stocks.enabled', false);
  try {
    assert.ok(!Object.hasOwn(manifest.contributes.configuration.properties, 'aShareTurnover.stocks.enabled'));
    assert.ok(
      !c
        .model()
        .flatMap((group) => group.fields)
        .some((field) => field.key === 'stocks.enabled')
    );
    const welcome = manifest.contributes.viewsWelcome.filter(
      (item) => item.view === 'welove42.aShareTurnover.marketWatch'
    );
    assert.equal(welcome.length, 1);
    assert.doesNotMatch(welcome[0].when, /stocks\.enabled/);
    assert.doesNotMatch(JSON.stringify(manifest.contributes.menus), /config\.aShareTurnover\.stocks\.enabled/);
    await send({ type: 'save', key: 'stocks.enabled', value: true });
    assert.equal(panel.webview.messages.at(-1).ok, false);
    assert.equal(h.values.get('aShareTurnover.stocks.enabled'), false);
    const fields = c.model().flatMap((group) => group.fields);
    assert.match(fields.find((f) => f.key === 'stockAlerts.mode').help, /暂停自选行情时不监测/);
    assert.match(fields.find((f) => f.key === 'risk.enabled').help, /启用成交额.*上证指数行情/);
    assert.doesNotMatch(fields.find((f) => f.key === 'risk.enabled').help, /开启自选行情/);
  } finally {
    c.dispose();
  }
});

test('市场设置可切换状态栏温度或涨跌家数，默认温度，拒绝无效选项', async () => {
  const { h, c, panel, send } = setup();
  try {
    const field = c
      .model()
      .find((g) => g.id === 'market')
      .fields.find((f) => f.key === 'temperature.statusBarMode');
    assert.equal(field.value, 'temperature');
    assert.deepEqual(
      field.options.map((o) => o.value),
      ['temperature', 'breadth']
    );
    await send({ type: 'save', key: field.key, value: 'breadth' });
    assert.equal(h.values.get('aShareTurnover.temperature.statusBarMode'), 'breadth');
    await send({ type: 'save', key: field.key, value: 'invalid' });
    assert.equal(panel.webview.messages.at(-1).ok, false);
    await send({ type: 'reset', key: field.key });
    assert.equal(
      c
        .model()
        .find((g) => g.id === 'market')
        .fields.find((f) => f.key === field.key).value,
      'temperature'
    );
  } finally {
    c.dispose();
  }
});

test('A 股状态栏轮播默认关闭，模式与间隔可保存、校验和恢复默认', async () => {
  const { h, c, panel, send } = setup();
  try {
    const field = (key) =>
      c
        .model()
        .find((g) => g.id === 'stocks')
        .fields.find((f) => f.key === key);
    const mode = field('stocks.statusBarRotation');
    const group = field('stocks.statusBarRotationGroup');
    const interval = field('stocks.statusBarRotationIntervalSeconds');
    assert.equal(mode.value, 'off');
    assert.deepEqual(
      mode.options.map((o) => o.value),
      ['off', 'all', 'group']
    );
    assert.match(mode.help, /不增加请求/);
    assert.deepEqual(group.options, [{ value: 'ungrouped', label: '未分组（0 只）' }]);
    assert.deepEqual(group.visibleWhen, { key: mode.key, value: 'group' });
    assert.equal(interval.value, 5);
    assert.equal(interval.min, 1);
    assert.equal(interval.max, 300);
    for (const value of ['all', 'group', 'off']) {
      await send({ type: 'save', key: mode.key, value });
      assert.equal(h.values.get('aShareTurnover.' + mode.key), value);
    }
    await send({ type: 'save', key: mode.key, value: 'invalid' });
    assert.equal(panel.webview.messages.at(-1).ok, false);
    assert.equal(h.values.get('aShareTurnover.' + mode.key), 'off');
    for (const value of [1, 300]) {
      await send({ type: 'save', key: interval.key, value });
      assert.equal(h.values.get('aShareTurnover.' + interval.key), value);
    }
    for (const value of [0, 301, 1.5, '5', NaN]) {
      await send({ type: 'save', key: interval.key, value });
      assert.equal(panel.webview.messages.at(-1).ok, false);
      assert.equal(h.values.get('aShareTurnover.' + interval.key), 300);
    }
    await send({ type: 'reset', key: interval.key });
    assert.equal(h.values.get('aShareTurnover.' + interval.key), 5);
    await send({ type: 'reset', key: mode.key });
    assert.equal(h.values.get('aShareTurnover.' + mode.key), 'off');
  } finally {
    c.dispose();
  }
});

test('港美状态栏显示开关和轮播方式分属两个分类，隐藏时也能设置轮播', async () => {
  const h = harness({
    'aShareTurnover.stocks.hkSymbols': ['hk00700', 'hk00941'],
    'aShareTurnover.stocks.usSymbols': ['usAAPL', 'usTSLA'],
    'aShareTurnover.stocks.hkGroups': [{ id: 'hk-focus', name: '港股关注', symbols: ['hk00700'] }],
    'aShareTurnover.stocks.usGroups': [{ id: 'us-focus', name: '美股关注', symbols: ['usTSLA'] }]
  });
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
  const stocks = new WatchlistController(h.context);
  const { SettingsController } = h.load('../dist/features/settings/controller.js');
  const c = new SettingsController(h.context, { stocks, sources: [stocks] });
  const quote = (symbol, name) => ({
    symbol,
    name,
    priceText: '100.00',
    percent: 1,
    delta: 1,
    previousClose: 99,
    date: '2026-11-30',
    timestamp: '20261130103000'
  });
  stocks.overseas.quotes.set('hk00700', quote('hk00700', '腾讯控股'));
  stocks.overseas.quotes.set('usAAPL', quote('usAAPL', '苹果'));
  c.open();
  const panel = h.panels[0];
  const token = panel.webview.html.match(/data-token="([a-f0-9]+)"/)[1];
  const send = async (message) => {
    panel.webview.receive.fire({ token, ...message });
    await c.queue;
  };
  const field = (key) =>
    c
      .model()
      .find((g) => g.id === 'stocks')
      .fields.find((f) => f.key === `stocks.${key}`);
  const visibility = (market) =>
    c
      .model()
      .find((g) => g.id === 'market')
      .fields.find((f) => f.key === `stocks.${market}StatusBarVisibleUI`);
  try {
    for (const [market, symbol, otherSymbol, group, otherGroup] of [
      ['hk', 'hk00700', 'usAAPL', 'hk-focus', 'us-focus'],
      ['us', 'usAAPL', 'hk00700', 'us-focus', 'hk-focus']
    ]) {
      const modeKey = `${market}StatusBarMode`;
      const symbolKey = `${market}StatusBarSymbol`;
      const groupKey = `${market}StatusBarGroup`;
      const intervalKey = `${market}StatusBarIntervalSeconds`;
      const mode = field(modeKey);
      const selected = field(symbolKey);
      const selectedGroup = field(groupKey);
      const interval = field(intervalKey);
      const visible = visibility(market);
      assert.equal(visible.type, 'boolean');
      assert.equal(visible.value, false);
      assert.equal(mode.value, 'fixed');
      assert.deepEqual(
        mode.options.map((o) => o.value),
        ['fixed', 'all', 'group']
      );
      assert.match(mode.help, /不增加请求/);
      assert.equal(selected.value, '');
      assert.equal(selected.options[0].value, '');
      assert.deepEqual(selected.visibleWhen, { key: `stocks.${modeKey}`, value: 'fixed' });
      assert.ok(
        selected.options.some((o) => o.value === symbol && o.label.includes(market === 'hk' ? '腾讯控股' : '苹果'))
      );
      assert.ok(!selected.options.some((o) => o.value === otherSymbol));
      assert.deepEqual(selectedGroup.visibleWhen, { key: `stocks.${modeKey}`, value: 'group' });
      assert.ok(selectedGroup.options.some((o) => o.value === group));
      assert.ok(selectedGroup.options.some((o) => o.value === 'ungrouped'));
      assert.ok(!selectedGroup.options.some((o) => o.value === otherGroup));
      assert.equal(interval.value, 5);
      assert.equal(interval.min, 1);
      assert.equal(interval.max, 300);
      assert.deepEqual(interval.visibleWhen, { key: `stocks.${modeKey}`, value: ['all', 'group'] });
      await send({ type: 'save', key: `stocks.${modeKey}`, value: 'group' });
      assert.notEqual(h.values.get(`aShareTurnover.stocks.${modeKey}`), 'group');
      assert.equal(h.values.get(`aShareTurnover.stocks.${market}StatusBarLastMode`), 'group');
      assert.equal(visibility(market).value, false);
      assert.equal(field(modeKey).value, 'group');
      await send({ type: 'save', key: visible.key, value: true });
      assert.equal(visibility(market).value, true);
      await send({ type: 'save', key: `stocks.${symbolKey}`, value: symbol });
      await send({ type: 'save', key: `stocks.${groupKey}`, value: group });
      await send({ type: 'save', key: `stocks.${intervalKey}`, value: 1 });
      assert.equal(h.values.get(`aShareTurnover.stocks.${modeKey}`), 'group');
      assert.equal(h.values.get(`aShareTurnover.stocks.${symbolKey}`), symbol);
      assert.equal(h.values.get(`aShareTurnover.stocks.${groupKey}`), group);
      assert.equal(h.values.get(`aShareTurnover.stocks.${intervalKey}`), 1);
      await send({ type: 'save', key: visible.key, value: false });
      assert.equal(visibility(market).value, false);
      assert.equal(field(modeKey).value, 'group');
      await send({ type: 'save', key: visible.key, value: true });
      assert.equal(h.values.get(`aShareTurnover.stocks.${modeKey}`), 'group');
      for (const [key, value] of [
        [modeKey, 'off'],
        [symbolKey, otherSymbol],
        [groupKey, otherGroup],
        [intervalKey, 0],
        [intervalKey, 301],
        [intervalKey, 1.5]
      ]) {
        await send({ type: 'save', key: `stocks.${key}`, value });
        assert.equal(panel.webview.messages.at(-1).ok, false);
      }
      assert.equal(h.values.get(`aShareTurnover.stocks.${symbolKey}`), symbol);
      assert.equal(h.values.get(`aShareTurnover.stocks.${groupKey}`), group);
      assert.equal(h.values.get(`aShareTurnover.stocks.${intervalKey}`), 1);
    }
    await stocks.groupingFor('hk').remove('hk-focus');
    assert.deepEqual(field('hkStatusBarGroup').options, [
      { value: 'ungrouped', label: '未分组（2 只）' },
      { value: 'hk-focus', label: '分组已删除，请重新选择' }
    ]);
    assert.ok(field('usStatusBarGroup').options.some((o) => o.value === 'us-focus'));
    await send({ type: 'save', key: 'stocks.hkStatusBarGroup', value: 'hk-focus' });
    assert.equal(panel.webview.messages.at(-1).ok, false);
    await send({ type: 'reset', key: 'stocks.hkStatusBarSymbol' });
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarSymbol'), '');
    await send({ type: 'reset', key: 'stocks.hkStatusBarMode' });
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'fixed');
    assert.equal(visibility('hk').value, true);
    await send({ type: 'reset', key: 'stocks.hkStatusBarVisibleUI' });
    assert.equal(visibility('hk').value, false);
    assert.equal(field('hkStatusBarMode').value, 'fixed');
  } finally {
    c.dispose();
    stocks.dispose();
  }
});

test('原生设置中的港美短代码正确匹配设置页选项；无效与跨市场值仍标记并拒绝保存', async () => {
  const h = harness({
    'aShareTurnover.stocks.hkSymbols': ['700', '941'],
    'aShareTurnover.stocks.usSymbols': ['aapl', 'tsla'],
    'aShareTurnover.stocks.hkStatusBarMode': 'fixed',
    'aShareTurnover.stocks.usStatusBarMode': 'fixed',
    'aShareTurnover.stocks.hkStatusBarSymbol': '700',
    'aShareTurnover.stocks.usStatusBarSymbol': 'AAPL.OQ'
  });
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
  const stocks = new WatchlistController(h.context);
  const { SettingsController } = h.load('../dist/features/settings/controller.js');
  const c = new SettingsController(h.context, { stocks, sources: [stocks] });
  let requests = 0;
  stocks.refresh = async () => requests++;
  stocks.overseas.refreshAll = async () => requests++;
  const field = (market) =>
    c
      .model()
      .find((g) => g.id === 'stocks')
      .fields.find((f) => f.key === `stocks.${market}StatusBarSymbol`);
  c.open();
  const panel = h.panels[0];
  const token = panel.webview.html.match(/data-token="([a-f0-9]+)"/)[1];
  const save = async (market, value) => {
    panel.webview.receive.fire({ token, type: 'save', key: `stocks.${market}StatusBarSymbol`, value });
    await c.queue;
    return panel.webview.messages.findLast((m) => m.type === 'result');
  };
  try {
    for (const [market, normalized, original] of [
      ['hk', 'hk00700', '700'],
      ['us', 'usAAPL', 'AAPL.OQ']
    ]) {
      const selected = field(market);
      assert.equal(selected.value, normalized);
      assert.ok(selected.options.some((option) => option.value === normalized && !option.label.includes('已不在自选')));
      assert.ok(!selected.options.some((option) => option.value === original));
      assert.equal(h.values.get(`aShareTurnover.stocks.${market}StatusBarSymbol`), original);
    }
    assert.equal((await save('hk', 'hk00941')).ok, true);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarSymbol'), 'hk00941');
    assert.equal((await save('us', 'usTSLA')).ok, true);
    assert.equal(h.values.get('aShareTurnover.stocks.usStatusBarSymbol'), 'usTSLA');
    for (const [market, invalid] of [
      ['hk', 'usTSLA'],
      ['us', 'hk00700'],
      ['hk', '../bad'],
      ['us', '../bad']
    ]) {
      assert.equal((await save(market, invalid)).ok, false);
      assert.notEqual(h.values.get(`aShareTurnover.stocks.${market}StatusBarSymbol`), invalid);
      h.values.set(`aShareTurnover.stocks.${market}StatusBarSymbol`, invalid);
      const selected = field(market);
      assert.equal(selected.value, invalid);
      assert.ok(selected.options.some((option) => option.value === invalid && option.label.includes('已不在自选')));
    }
    h.values.set('aShareTurnover.stocks.hkStatusBarSymbol', '12345');
    assert.ok(field('hk').options.some((option) => option.value === '12345' && option.label.includes('已不在自选')));
    assert.equal(requests, 0);
  } finally {
    c.dispose();
    stocks.dispose();
  }
});

test('轮播设置随 A 股分组增删改实时更新，拒绝失效分组且不请求行情', async () => {
  const h = harness({
    'aShareTurnover.stocks.symbols': ['sz002475', 'sz' + '000' + '002'],
    'aShareTurnover.stocks.hkSymbols': ['hk00700'],
    'aShareTurnover.stocks.usSymbols': ['usAAPL']
  });
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
  const stocks = new WatchlistController(h.context);
  const { SettingsController } = h.load('../dist/features/settings/controller.js');
  const c = new SettingsController(h.context, { stocks, sources: [stocks] });
  let requests = 0;
  stocks.refresh = async () => requests++;
  stocks.overseas.refreshAll = async () => requests++;
  c.open();
  const panel = h.panels[0];
  const token = panel.webview.html.match(/data-token="([a-f0-9]+)"/)[1];
  const send = async (message) => {
    panel.webview.receive.fire({ token, ...message });
    await c.queue;
  };
  const field = () =>
    panel.webview.messages
      .filter((m) => m.type === 'state')
      .at(-1)
      .groups.find((g) => g.id === 'stocks')
      .fields.find((f) => f.key === 'stocks.statusBarRotationGroup');
  try {
    assert.equal(stocks.config.statusBarRotationGroup, 'ungrouped');
    await send({ type: 'ready' });
    assert.deepEqual(field().options, [{ value: 'ungrouped', label: '未分组（2 只）' }]);
    const aId = await stocks.groupingFor('a').create('A 股关注');
    const hkId = await stocks.groupingFor('hk').create('港股关注');
    const usId = await stocks.groupingFor('us').create('美股关注');
    await stocks.groupingFor('a').move('sz002475', aId);
    assert.deepEqual(field().options, [
      { value: aId, label: 'A 股关注（1 只）' },
      { value: 'ungrouped', label: '未分组（1 只）' }
    ]);
    await send({ type: 'save', key: 'stocks.statusBarRotation', value: 'group' });
    await send({ type: 'save', key: 'stocks.statusBarRotationGroup', value: aId });
    await send({ type: 'save', key: 'stocks.statusBarRotationIntervalSeconds', value: 1 });
    assert.equal(h.values.get('aShareTurnover.stocks.statusBarRotationGroup'), aId);
    for (const id of [hkId, usId, 'missing']) {
      await send({ type: 'save', key: 'stocks.statusBarRotationGroup', value: id });
      assert.equal(panel.webview.messages.at(-1).ok, false);
      assert.equal(h.values.get('aShareTurnover.stocks.statusBarRotationGroup'), aId);
    }
    await stocks.groupingFor('a').rename(aId, '长期持有');
    assert.equal(field().options[0].label, '长期持有（1 只）');
    await stocks.groupingFor('a').remove(aId);
    assert.equal(field().value, aId);
    assert.deepEqual(field().options, [
      { value: 'ungrouped', label: '未分组（2 只）' },
      { value: aId, label: '分组已删除，请重新选择' }
    ]);
    await send({ type: 'save', key: 'stocks.statusBarRotationGroup', value: aId });
    assert.equal(panel.webview.messages.at(-1).ok, false);
    await send({ type: 'save', key: 'stocks.statusBarRotationGroup', value: 'ungrouped' });
    assert.equal(h.values.get('aShareTurnover.stocks.statusBarRotationGroup'), 'ungrouped');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests, 0);
  } finally {
    c.dispose();
    stocks.dispose();
  }
});

test('配色设置支持三种模式与 HEX 校验，恢复默认并提供条件颜色控件', async () => {
  const { h, c, panel, send } = setup();
  try {
    const fields = c.model().find((g) => g.id === 'stocks').fields;
    assert.deepEqual(
      fields.find((f) => f.key === 'stocks.colorMode').options.map((o) => o.label),
      ['红涨绿跌', '跟随主题', '自定义']
    );
    const color = fields.find((f) => f.key === 'stocks.upColor');
    assert.equal(color.type, 'color');
    assert.equal(color.visibleWhen.value, 'custom');
    for (const value of ['neutral', 'custom', 'redUpGreenDown']) {
      await send({ type: 'save', key: 'stocks.colorMode', value });
      assert.equal(h.values.get('aShareTurnover.stocks.colorMode'), value);
    }
    await send({ type: 'save', key: 'stocks.upColor', value: ' #AABBCC ' });
    assert.equal(h.values.get('aShareTurnover.stocks.upColor'), '#aabbcc');
    for (const value of ['red', '#fff', '#12345678', '#12345g', '"><svg/>', null]) {
      await send({ type: 'save', key: 'stocks.upColor', value });
      assert.equal(panel.webview.messages.at(-1).ok, false);
      assert.equal(h.values.get('aShareTurnover.stocks.upColor'), '#aabbcc');
    }
    await send({ type: 'reset', key: 'stocks.upColor' });
    assert.equal(h.values.get('aShareTurnover.stocks.upColor'), '#f14c4c');
  } finally {
    c.dispose();
  }
});

test('设置页可切换板块涨跌榜并恢复默认，拒绝无效方向', async () => {
  const { h, c, panel, send } = setup();
  try {
    const field = c
      .model()
      .find((g) => g.id === 'market')
      .fields.find((f) => f.key === 'sectors.direction');
    assert.equal(field.value, 'gainers');
    assert.deepEqual(
      field.options.map((o) => o.label),
      ['涨幅前十', '跌幅前十']
    );
    await send({ type: 'save', key: field.key, value: 'losers' });
    assert.equal(h.values.get('aShareTurnover.sectors.direction'), 'losers');
    await send({ type: 'save', key: field.key, value: 'unknown' });
    assert.equal(panel.webview.messages.at(-1).ok, false);
    await send({ type: 'reset', key: field.key });
    assert.equal(h.values.get('aShareTurnover.sectors.direction'), 'gainers');
  } finally {
    c.dispose();
  }
});

test('大盘成交额提醒在设置页调整开关和阈值，拒绝无效值且支持恢复默认', async () => {
  const { h, c, panel, send } = setup();
  try {
    const fields = c.model().find((g) => g.id === 'risk').fields;
    assert.equal(fields.find((f) => f.key === 'turnoverAlerts.enabled').value, true);
    assert.equal(fields.find((f) => f.key === 'turnoverAlerts.percent').value, 20);
    assert.equal(fields.find((f) => f.key === 'turnoverAlerts.colorize').value, true);
    for (const [key, value] of [
      ['turnoverAlerts.enabled', false],
      ['turnoverAlerts.percent', 25.5],
      ['turnoverAlerts.colorize', false]
    ]) {
      await send({ type: 'save', key, value });
      assert.equal(h.values.get('aShareTurnover.' + key), value);
    }
    for (const value of [0, 101, '20', NaN]) {
      await send({ type: 'save', key: 'turnoverAlerts.percent', value });
      assert.equal(panel.webview.messages.at(-1).ok, false);
    }
    await send({ type: 'reset', key: 'turnoverAlerts.percent' });
    assert.equal(h.values.get('aShareTurnover.turnoverAlerts.percent'), 20);
  } finally {
    c.dispose();
  }
});

test('极速异动设置可独立开关、校验参数和恢复确认的默认规则', async () => {
  const { h, c, panel, send } = setup();
  const field = (key) =>
    c
      .model()
      .find((g) => g.id === 'risk')
      .fields.find((f) => f.key === key);
  try {
    const enabled = 'stockAlerts.rapid.enabled';
    assert.equal(field(enabled).value, true);
    for (const [name, initial, next, invalid] of [
      ['windowSeconds', 60, 90, [0, 301, 20.5]],
      ['points', 5, 2.5, [0, 101, '2', NaN]],
      ['cooldownMinutes', 5, 2, [0, 61, 2.5]]
    ]) {
      const key = 'stockAlerts.rapid.' + name;
      assert.equal(field(key).value, initial);
      assert.deepEqual(field(key).visibleWhen, { key: enabled, value: true });
      await send({ type: 'save', key, value: next });
      assert.equal(h.values.get('aShareTurnover.' + key), next);
      for (const value of invalid) {
        await send({ type: 'save', key, value });
        assert.equal(panel.webview.messages.at(-1).ok, false);
      }
      await send({ type: 'reset', key });
      assert.equal(field(key).value, initial);
    }
    await send({ type: 'save', key: enabled, value: false });
    assert.equal(field(enabled).value, false);
    assert.equal(field('stockAlerts.limitEvents').value, true);
    assert.equal(field('stockAlerts.mode').value, 'whenVisible');
  } finally {
    c.dispose();
  }
});

test('A股涨跌停事件在设置页默认开启，可独立关闭并恢复，不改变提醒模式', async () => {
  const { h, c, panel, send } = setup();
  try {
    const fields = c.model().find((g) => g.id === 'risk').fields;
    const field = fields.find((f) => f.key === 'stockAlerts.limitEvents');
    assert.equal(field.value, true);
    await send({ type: 'save', key: field.key, value: false });
    assert.equal(h.values.get('aShareTurnover.stockAlerts.limitEvents'), false);
    assert.equal(
      c
        .model()
        .find((g) => g.id === 'risk')
        .fields.find((f) => f.key === 'stockAlerts.mode').value,
      'whenVisible'
    );
    await send({ type: 'save', key: field.key, value: 'yes' });
    assert.equal(panel.webview.messages.at(-1).ok, false);
    await send({ type: 'reset', key: field.key });
    assert.equal(
      c
        .model()
        .find((g) => g.id === 'risk')
        .fields.find((f) => f.key === field.key).value,
      true
    );
  } finally {
    c.dispose();
  }
});
test('无效配置、未授权命令和过期页面不能写入；老板键关闭设置页', async () => {
  const { h, c, panel, send } = setup();
  try {
    for (const [key, value] of [
      ['news.refreshIntervalSeconds', 0],
      ['news.refreshIntervalSeconds', 12.5],
      ['risk.dropPercent', NaN],
      ['additionalClosedDates', ['2026-02-30']],
      ['stockAlerts.mode', 'invalid'],
      ['reminders.categories', ['invalid']],
      ['stocks.symbols', ['sh600519']],
      ['unknown', true]
    ]) {
      await send({ type: 'save', key, value });
      assert.equal(panel.webview.messages.at(-1).ok, false);
      assert.equal(h.values.size, 0);
    }
    await send({ type: 'save', token: 'wrong', key: 'enabled', value: false });
    assert.equal(h.values.size, 0);
    await send({ type: 'action', action: 'workbench.action.terminal.new' });
    assert.equal(panel.webview.messages.at(-1).ok, false);
    c.setHidden(true);
    assert.equal(panel.disposed, true);
    c.open();
    assert.equal(h.panels.length, 1);
    await send({ type: 'save', key: 'enabled', value: false });
    assert.equal(h.values.size, 0);
  } finally {
    c.dispose();
  }
});
test('新闻设置以默认开启的标题高亮替换启用开关，保存和恢复默认生效', async () => {
  const { h, c, panel, send } = setup();
  try {
    await send({ type: 'ready' });
    const news = panel.webview.messages.at(-1).groups.find((g) => g.id === 'news');
    assert.deepEqual(
      news.fields.map((f) => f.key),
      ['news.highlightTitles', 'news.refreshIntervalSeconds']
    );
    assert.deepEqual(news.actions, []);
    assert.equal(news.fields[0].label, '高亮新闻标题');
    assert.equal(news.fields[0].value, true);
    assert.match(news.fields[0].help, /关闭.*普通/);
    await send({ type: 'save', key: 'news.highlightTitles', value: false });
    assert.equal(h.values.get('aShareTurnover.news.highlightTitles'), false);
    await send({ type: 'reset', key: 'news.highlightTitles' });
    assert.equal(h.values.get('aShareTurnover.news.highlightTitles'), true);
    assert.equal(
      manifest.contributes.commands.some((c) => /news\.(source|setToken)$/.test(c.command)),
      false
    );
    await send({ type: 'action', action: 'news.setToken' });
    assert.equal(panel.webview.messages.at(-1).ok, false);
  } finally {
    c.dispose();
  }
});

test('写入错误留在页面，不返回成功；已有工作区覆盖写入相同层级', async () => {
  const { h, c, panel, send } = setup();
  try {
    const original = h.api.workspace.getConfiguration;
    let target;
    h.api.ConfigurationTarget.Workspace = 2;
    h.api.workspace.getConfiguration = (...args) => ({
      ...original(...args),
      inspect: () => ({ workspaceValue: 'concept' }),
      update: async (_key, _value, t) => {
        target = t;
        throw new Error('设置文件只读');
      }
    });
    await send({ type: 'save', key: 'sectors.category', value: 'industry' });
    assert.equal(target, 2);
    assert.match(panel.webview.messages.at(-1).error, /只读/);
  } finally {
    c.dispose();
  }
});
test('分组名单显示名称和代码，直接移除所选项目，拒绝跨组或过期项目', async () => {
  let ids = ['sh600105', 'sh600519'],
    added = 0;
  const removed = [];
  const { c, panel, send } = setup({
    lists: {
      'stocks.symbols': {
        ids: () => ids,
        name: (id) => (id === 'sh600105' ? '永鼎股份' : '贵州茅台'),
        add: () => {
          added++;
        },
        remove: (id) => {
          removed.push(id);
          ids = ids.filter((s) => s !== id);
        }
      }
    }
  });
  try {
    await send({ type: 'ready' });
    const field = panel.webview.messages
      .at(-1)
      .groups.find((g) => g.id === 'stocks')
      .fields.find((f) => f.key === 'stocks.symbols');
    assert.deepEqual(field.items, [
      { id: 'sh600105', name: '永鼎股份' },
      { id: 'sh600519', name: '贵州茅台' }
    ]);
    assert.equal(field.addLabel, '添加 A 股');
    await send({ type: 'list', key: 'stocks.symbols', operation: 'add' });
    assert.equal(added, 1);
    await send({ type: 'list', key: 'stocks.symbols', operation: 'remove', id: 'sh600105' });
    assert.deepEqual(removed, ['sh600105']);
    assert.deepEqual(ids, ['sh600519']);
    for (const id of ['sh600105', 'hk00700', '__proto__']) {
      await send({ type: 'list', key: 'stocks.symbols', operation: 'remove', id });
      assert.equal(panel.webview.messages.at(-1).ok, false);
    }
    await send({ type: 'list', key: 'stocks.hkSymbols', operation: 'remove', id: 'sh600519' });
    assert.equal(panel.webview.messages.at(-1).ok, false);
    assert.deepEqual(ids, ['sh600519']);
  } finally {
    c.dispose();
  }
});
test('报价补齐名称时更新设置名单，相同名称不会反复重绘，隐藏后忽略名单操作', async () => {
  const h = harness(),
    emitter = new h.api.EventEmitter();
  let name,
    calls = 0;
  const { c, panel, send } = setup({
    sources: [{ onDidChangeTreeData: emitter.event }],
    lists: { 'stocks.usSymbols': { ids: () => ['usAAPL'], name: () => name, add: () => calls++ } }
  });
  try {
    await send({ type: 'ready' });
    const before = panel.webview.messages.length;
    emitter.fire();
    assert.equal(panel.webview.messages.length, before);
    name = '苹果';
    emitter.fire();
    assert.equal(panel.webview.messages.length, before + 1);
    assert.equal(
      panel.webview.messages
        .at(-1)
        .groups.find((g) => g.id === 'stocks')
        .fields.find((f) => f.key === 'stocks.usSymbols').items[0].name,
      '苹果'
    );
    c.setHidden(true);
    await send({ type: 'list', key: 'stocks.usSymbols', operation: 'add' });
    assert.equal(calls, 0);
  } finally {
    c.dispose();
    emitter.dispose();
  }
});

test('设置页分组操作写入实际自选，拒绝跨市场个股、越界分组和直接覆盖分组配置', async () => {
  const h = harness({ 'aShareTurnover.stocks.symbols': ['sh600105', 'sh600519'] });
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js'),
    stocks = new WatchlistController(h.context);
  stocks.paused = true;
  const { SettingsController } = h.load('../dist/features/settings/controller.js'),
    c = new SettingsController(h.context, {
      stocks,
      sources: [stocks],
      lists: { 'stocks.symbols': { ids: () => stocks.config.symbols, name: () => '示例股票' } }
    });
  c.open();
  const panel = h.panels[0],
    token = panel.webview.html.match(/data-token="([a-f0-9]+)"/)[1];
  const send = async (m) => {
    panel.webview.receive.fire({ token, ...m });
    await c.queue;
  };
  try {
    const id = await stocks.grouping.create('观察');
    await send({ type: 'ready' });
    const fields = panel.webview.messages.at(-1).groups.find((g) => g.id === 'stocks').fields;
    assert.equal(
      fields.some((f) => f.key === 'stocks.groups'),
      false
    );
    assert.equal(fields.find((f) => f.key === 'stocks.symbols').stockGroups[0].name, '观察');
    await send({ type: 'stockGroup', key: 'stocks.symbols', operation: 'move', groupId: id, id: 'sh600105' });
    assert.deepEqual(stocks.grouping.bucket(id).symbols, ['sh600105']);
    for (const m of [
      { type: 'stockGroup', key: 'stocks.symbols', operation: 'move', groupId: id, id: 'hk00700' },
      { type: 'stockGroup', key: 'stocks.symbols', operation: 'move', groupId: 'missing', id: 'sh600105' },
      { type: 'stockGroup', key: 'stocks.symbols', operation: 'remove', groupId: 'ungrouped' },
      { type: 'stockGroup', key: 'funds.symbols', operation: 'create' },
      { type: 'save', key: 'stocks.groups', value: [] }
    ]) {
      await send(m);
      assert.equal(panel.webview.messages.at(-1).ok, false);
    }
    await send({ type: 'stockGroup', key: 'stocks.symbols', operation: 'remove', groupId: id });
    assert.equal(stocks.config.groups.length, 0);
    assert.equal(stocks.config.symbols.length, 2);
    c.setHidden(true);
    await send({ type: 'stockGroup', key: 'stocks.symbols', operation: 'create' });
    assert.equal(stocks.config.groups.length, 0);
  } finally {
    c.dispose();
    stocks.dispose();
  }
});

test('设置页独立管理港股与美股分组，不串市场，错误保留原名单', async () => {
  const h = harness({ 'aShareTurnover.stocks.hkSymbols': ['hk00700'], 'aShareTurnover.stocks.usSymbols': ['usAAPL'] });
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js'),
    stocks = new WatchlistController(h.context);
  stocks.paused = true;
  const { SettingsController } = h.load('../dist/features/settings/controller.js'),
    c = new SettingsController(h.context, { stocks, sources: [stocks] });
  c.open();
  const panel = h.panels[0],
    token = panel.webview.html.match(/data-token="([a-f0-9]+)"/)[1];
  const send = async (m) => {
    panel.webview.receive.fire({ token, ...m });
    await c.queue;
  };
  const lastResult = () => panel.webview.messages.filter((m) => m.type === 'result').at(-1);
  try {
    h.api.window.showInputBox = async () => '持仓';
    for (const [market, symbol] of [
      ['hk', 'hk00700'],
      ['us', 'usAAPL']
    ]) {
      const key = `stocks.${market}Symbols`,
        grouping = stocks.groupingFor(market);
      await send({ type: 'stockGroup', key, operation: 'create' });
      assert.equal(lastResult().ok, true);
      const groupId = grouping.groups[0].id;
      await send({ type: 'stockGroup', key, operation: 'move', id: symbol, groupId });
      assert.equal(grouping.idFor(symbol), groupId);
      h.api.window.showInputBox = async (options) => (options.value ? '长期持仓' : '持仓');
      await send({ type: 'stockGroup', key, operation: 'rename', groupId });
      assert.equal(grouping.groups[0].name, '长期持仓');
      const fields = c.model().find((g) => g.id === 'stocks').fields;
      assert.equal(
        fields.some((f) => f.key === `stocks.${market}Groups`),
        false
      );
      assert.deepEqual(fields.find((f) => f.key === key).stockGroups[0].symbols, [symbol]);
      for (const message of [
        { type: 'stockGroup', key, operation: 'move', id: market === 'hk' ? 'usAAPL' : 'hk00700', groupId },
        { type: 'stockGroup', key, operation: 'remove', groupId: 'ungrouped' },
        { type: 'save', key: `stocks.${market}Groups`, value: [] }
      ]) {
        await send(message);
        assert.equal(lastResult().ok, false);
      }
      await send({ type: 'stockGroup', key, operation: 'remove', groupId });
      assert.equal(grouping.groups.length, 0);
      assert.deepEqual(grouping.config.symbols, [symbol]);
    }
    assert.equal(stocks.grouping.groups.length, 0);
  } finally {
    c.dispose();
    stocks.dispose();
  }
});
