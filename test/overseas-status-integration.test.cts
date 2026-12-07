'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');

function quote(symbol, name, price, percent) {
  return {
    symbol,
    name,
    priceText: price.toFixed(2),
    price,
    previousClose: price - 1,
    delta: 1,
    percent,
    high: price + 1,
    low: price - 2,
    date: '2026-11-27',
    timestamp: '20261127150000',
    volume: 1000
  };
}

function setup(configuration = {}) {
  const h = harness({
    'aShareTurnover.stocks.enabled': false,
    'aShareTurnover.stocks.symbols': ['sh600000'],
    'aShareTurnover.stocks.hkSymbols': ['hk00700', 'hk09988'],
    'aShareTurnover.stocks.usSymbols': ['usAAPL', 'usMSFT'],
    'aShareTurnover.stocks.hkGroups': [{ id: 'hk-focus', name: '港股观察', symbols: ['hk00700'] }],
    'aShareTurnover.stocks.usGroups': [{ id: 'us-focus', name: '美股观察', symbols: ['usAAPL'] }],
    ...configuration
  });
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
  let now = new Date('2026-11-28T10:00:00+08:00');
  const calls = { a: 0, overseas: 0, extended: 0, history: 0 };
  const c = new WatchlistController(h.context, {
    now: () => now,
    provider: {
      load: async () => {
        calls.a++;
        return { quotes: new Map(), errors: new Map() };
      }
    },
    insightsProvider: {
      load: async () => {
        calls.history++;
        return {};
      }
    }
  });
  c.overseas.request = async () => {
    calls.overseas++;
    return '';
  };
  c.overseas.extendedProvider = {
    load: async () => {
      calls.extended++;
      return { quotes: new Map(), errors: new Map() };
    }
  };
  c.quotes.set('sh000001', quote('sh000001', '上证指数', 3653, -0.58));
  for (const q of [
    quote('hk00700', '腾讯控股', 500, 1),
    quote('hk09988', '阿里巴巴', 100, -1),
    quote('usAAPL', '苹果', 200, 2),
    quote('usMSFT', '微软', 400, -2)
  ])
    c.overseas.quotes.set(q.symbol, q);
  // 启用侧栏指标的请求条件，确保状态栏提示自身不会触发指标请求。
  c.tree.visible = true;
  return {
    ...h,
    c,
    calls,
    setNow: (value) => {
      now = new Date(value);
    }
  };
}

test('旧港美状态栏模式兼容拆分后的显示开关和轮播设置', async () => {
  for (const mode of ['off', 'fixed', 'all', 'group']) {
    const h = setup({
      'aShareTurnover.stocks.hkStatusBarMode': mode,
      'aShareTurnover.stocks.usStatusBarMode': mode,
      'aShareTurnover.stocks.hkStatusBarGroup': 'hk-focus',
      'aShareTurnover.stocks.usStatusBarGroup': 'us-focus'
    });
    const { c, calls } = h;
    const { SettingsController } = h.load('../dist/features/settings/controller.js');
    const settings = new SettingsController(h.context, { stocks: c, sources: [c] });
    try {
      c.publish(true);
      const groups = settings.model();
      const market = groups.find((item) => item.id === 'market');
      const stocks = groups.find((item) => item.id === 'stocks');
      for (const name of ['hk', 'us']) {
        const visibleKey = `stocks.${name}StatusBarVisibleUI`;
        const modeKey = `stocks.${name}StatusBarMode`;
        const visible = market.fields.find((item) => item.key === visibleKey);
        const display = stocks.fields.find((item) => item.key === modeKey);
        assert.ok(visible, `${mode}: ${visibleKey} 应放在状态栏与市场`);
        assert.ok(display, `${mode}: ${modeKey} 应放在自选与图表`);
        assert.equal(stocks.fields.some((item) => item.key === visibleKey), false);
        assert.equal(market.fields.some((item) => item.key === modeKey), false);
        assert.deepEqual(display.options.map((option) => option.value), ['fixed', 'all', 'group']);
        assert.equal(visible.value, mode !== 'off');
        assert.equal(display.value, mode === 'off' ? 'fixed' : mode);
        assert.equal(c.overseas.statusItems[name].visible === true, mode !== 'off');
        assert.equal(h.values.get(`aShareTurnover.${modeKey}`), mode);
      }
      assert.deepEqual(calls, { a: 0, overseas: 0, extended: 0, history: 0 });
    } finally {
      settings.dispose();
      c.dispose();
    }
  }
});

test('港美显示和轮播跨分类联动，隐藏保留模式且切换不会请求或重绘自选', async () => {
  const h = setup({
    'aShareTurnover.stocks.hkStatusBarMode': 'group',
    'aShareTurnover.stocks.hkStatusBarGroup': 'hk-focus',
    'aShareTurnover.stocks.hkStatusBarIntervalSeconds': 3,
    'aShareTurnover.stocks.usStatusBarMode': 'all',
    'aShareTurnover.stocks.usStatusBarGroup': 'us-focus',
    'aShareTurnover.stocks.usStatusBarIntervalSeconds': 2
  });
  const { c, calls } = h;
  const { SettingsController } = h.load('../dist/features/settings/controller.js');
  const settings = new SettingsController(h.context, { stocks: c, sources: [c] });
  h.setNow('2026-11-27T10:00:00+08:00');
  const aSymbol = c.config.symbols[0];
  c.quotes.set(aSymbol, quote(aSymbol, '浦发银行', 10, 1));
  c.publish(true);
  settings.open('market');
  const panel = h.panels[0];
  const token = panel.webview.html.match(/data-token="([a-f0-9]+)"/)[1];
  panel.webview.receive.fire({ token, type: 'ready' });
  const field = (key) =>
    panel.webview.messages
      .findLast((message) => message.type === 'state')
      .groups.flatMap((group) => group.fields)
      .find((item) => item.key === key);
  const save = async (key, value) => {
    panel.webview.receive.fire({ token, type: 'save', key, value });
    await settings.queue;
    assert.equal(panel.webview.messages.findLast((message) => message.type === 'result').ok, true, key);
  };
  let redraws = 0;
  const paint = (element) => {
    c.getTreeItem(element);
    for (const child of c.getChildren(element)) paint(child);
  };
  const viewSubscription = c.onDidChangeTreeData((event) => {
    for (const element of Array.isArray(event) ? event : [event]) {
      redraws++;
      if (element == null) for (const root of c.getChildren()) paint(root);
      else paint(element);
    }
  });
  try {
    const { hk, us } = c.overseas.statusItems;
    const aText = c.status.text;
    assert.equal(field('stocks.hkStatusBarVisibleUI').value, true);
    assert.equal(field('stocks.hkStatusBarMode').value, 'group');
    assert.equal(field('stocks.usStatusBarVisibleUI').value, true);
    const usText = us.text;

    // 关闭并重新开启时恢复同一分组、间隔和模式。
    await save('stocks.hkStatusBarVisibleUI', false);
    assert.equal(hk.visible, false);
    assert.equal(field('stocks.hkStatusBarVisibleUI').value, false);
    assert.equal(field('stocks.hkStatusBarMode').value, 'group');
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'off');
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarLastMode'), 'group');
    await save('stocks.hkStatusBarVisibleUI', true);
    assert.equal(hk.visible, true);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'group');
    assert.match(hk.tooltip.value, /港股观察，每 3 秒切换/);

    // 隐藏期间选择另一个轮播模式不会重新显示，开启后才使用新模式。
    await save('stocks.hkStatusBarVisibleUI', false);
    await save('stocks.hkStatusBarMode', 'all');
    assert.equal(hk.visible, false);
    assert.equal(field('stocks.hkStatusBarVisibleUI').value, false);
    assert.equal(field('stocks.hkStatusBarMode').value, 'all');
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'off');
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarLastMode'), 'all');
    await save('stocks.hkStatusBarVisibleUI', true);
    assert.equal(hk.visible, true);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'all');
    assert.match(hk.tooltip.value, /全部港股自选，每 3 秒切换/);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarGroup'), 'hk-focus');

    // 原生设置仍可控制显示，且两项设置页的值同时更新。
    await h.api.workspace.getConfiguration('aShareTurnover').update('stocks.hkStatusBarMode', 'off');
    assert.equal(hk.visible, false);
    assert.equal(field('stocks.hkStatusBarVisibleUI').value, false);
    await h.api.workspace.getConfiguration('aShareTurnover').update('stocks.hkStatusBarMode', 'group');
    assert.equal(hk.visible, true);
    assert.equal(field('stocks.hkStatusBarVisibleUI').value, true);
    assert.equal(field('stocks.hkStatusBarMode').value, 'group');
    assert.equal(us.visible, true);
    assert.equal(us.text, usText);
    assert.equal(c.status.text, aText);

    // 美股也支持隐藏后变更分组轮播，且不会影响港股与 A 股。
    await save('stocks.usStatusBarVisibleUI', false);
    await save('stocks.usStatusBarMode', 'group');
    assert.equal(us.visible, false);
    assert.equal(field('stocks.usStatusBarMode').value, 'group');
    await save('stocks.usStatusBarVisibleUI', true);
    assert.equal(us.visible, true);
    assert.match(us.tooltip.value, /美股观察，每 2 秒切换/);
    assert.equal(hk.visible, true);
    assert.equal(field('stocks.hkStatusBarMode').value, 'group');
    assert.equal(c.status.text, aText);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(redraws, 0);
    assert.deepEqual(calls, { a: 0, overseas: 0, extended: 0, history: 0 });

    c.emitter.fire(undefined);
    assert.ok(redraws > 0);
    assert.ok(calls.history > 0);
  } finally {
    viewSubscription.dispose();
    settings.dispose();
    c.dispose();
  }
});

test('隐藏后重启仍可恢复所选分组轮播，港美互不影响', async () => {
  const h = setup({
    'aShareTurnover.stocks.hkStatusBarMode': 'group',
    'aShareTurnover.stocks.hkStatusBarGroup': 'hk-focus',
    'aShareTurnover.stocks.hkStatusBarIntervalSeconds': 7,
    'aShareTurnover.stocks.usStatusBarMode': 'all'
  });
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
  let restored;
  let firstDisposed = false;
  try {
    h.c.publish(true);
    await h.c.overseas.setStatusVisibility('hk', false);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarLastMode'), 'group');
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'off');
    h.c.dispose();
    firstDisposed = true;

    restored = new WatchlistController(h.context, {
      now: () => new Date('2026-11-28T10:00:00+08:00'),
      provider: { load: async () => { throw new Error('切换状态栏不应请求行情'); } },
      insightsProvider: { load: async () => { throw new Error('切换状态栏不应请求历史'); } }
    });
    restored.publish(true);
    assert.equal(restored.overseas.statusItems.hk.visible === true, false);
    assert.equal(restored.overseas.statusItems.us.visible, true);
    assert.equal(restored.overseas.statusDisplayMode('hk'), 'group');
    await restored.overseas.setStatusVisibility('hk', true);
    assert.equal(restored.overseas.statusItems.hk.visible, true);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'group');
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarGroup'), 'hk-focus');
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarIntervalSeconds'), 7);
    assert.match(restored.overseas.statusItems.hk.tooltip.value, /港股观察，每 7 秒切换/);
    assert.equal(h.values.get('aShareTurnover.stocks.usStatusBarMode'), 'all');
    assert.deepEqual(h.calls, { a: 0, overseas: 0, extended: 0, history: 0 });
  } finally {
    restored?.dispose();
    if (!firstDisposed) h.c.dispose();
  }
});

test('显示和轮播写入回退到本机时设置页仍同步，图钉可从隐藏切换到固定显示', async () => {
  const h = setup({
    'aShareTurnover.stocks.hkStatusBarMode': 'group',
    'aShareTurnover.stocks.hkStatusBarGroup': 'hk-focus'
  });
  const { c, calls } = h;
  const { SettingsController } = h.load('../dist/features/settings/controller.js');
  const settings = new SettingsController(h.context, { stocks: c, sources: [c] });
  c.publish(true);
  settings.open('market');
  const panel = h.panels[0];
  const token = panel.webview.html.match(/data-token="([a-f0-9]+)"/)[1];
  panel.webview.receive.fire({ token, type: 'ready' });
  const field = (key) =>
    panel.webview.messages
      .findLast((message) => message.type === 'state')
      .groups.flatMap((group) => group.fields)
      .find((item) => item.key === key);
  const save = async (key, value) => {
    panel.webview.receive.fire({ token, type: 'save', key, value });
    await settings.queue;
    assert.equal(panel.webview.messages.findLast((message) => message.type === 'result').ok, true, key);
  };
  const getConfiguration = h.api.workspace.getConfiguration;
  try {
    h.api.workspace.getConfiguration = (section) => {
      const config = getConfiguration(section);
      return {
        ...config,
        update: async (key, ...args) => {
          if (section === 'aShareTurnover' && key.startsWith('stocks.hkStatusBar'))
            throw new Error('settings.json 不可写');
          return config.update(key, ...args);
        }
      };
    };
    await save('stocks.hkStatusBarVisibleUI', false);
    assert.equal(c.overseas.statusItems.hk.visible, false);
    assert.equal(field('stocks.hkStatusBarVisibleUI').value, false);
    assert.equal(field('stocks.hkStatusBarMode').value, 'group');
    assert.equal(h.store.get('stockSettingsFallback')['stocks.hkStatusBarMode'], 'off');
    await save('stocks.hkStatusBarMode', 'all');
    assert.equal(c.overseas.statusItems.hk.visible, false);
    assert.equal(field('stocks.hkStatusBarMode').value, 'all');
    assert.equal(h.store.get('stockSettingsFallback')['stocks.hkStatusBarLastMode'], 'all');

    await c.overseas.selectStatus(c.overseas.element('hk09988'));
    assert.equal(c.overseas.statusItems.hk.visible, true);
    assert.equal(field('stocks.hkStatusBarVisibleUI').value, true);
    assert.equal(field('stocks.hkStatusBarMode').value, 'fixed');
    assert.equal(field('stocks.hkStatusBarSymbol').value, 'hk09988');
    assert.match(c.overseas.statusItems.hk.text, /阿里巴巴/);

    h.api.workspace.getConfiguration = getConfiguration;
    await save('stocks.hkStatusBarVisibleUI', false);
    await save('stocks.hkStatusBarVisibleUI', true);
    assert.equal(c.overseas.statusItems.hk.visible, true);
    assert.equal(field('stocks.hkStatusBarMode').value, 'fixed');
    assert.equal(Object.hasOwn(h.store.get('stockSettingsFallback'), 'stocks.hkStatusBarMode'), false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, { a: 0, overseas: 0, extended: 0, history: 0 });
  } finally {
    h.api.workspace.getConfiguration = getConfiguration;
    settings.dispose();
    c.dispose();
  }
});

test('海外设置即时生效，独立于 A 股状态栏，也不产生行情或历史指标请求', async () => {
  const h = setup();
  const { c, calls } = h;
  try {
    c.publish(true);
    assert.equal(c.overseas.statusItems.hk.visible, undefined);
    assert.equal(c.overseas.statusItems.us.visible, undefined);
    const aText = c.status.text;
    for (const [key, value] of [
      ['stocks.hkStatusBarMode', 'fixed'],
      ['stocks.hkStatusBarSymbol', 'hk09988'],
      ['stocks.hkStatusBarGroup', 'hk-focus'],
      ['stocks.hkStatusBarIntervalSeconds', 1],
      ['stocks.usStatusBarMode', 'fixed'],
      ['stocks.usStatusBarSymbol', 'usMSFT'],
      ['stocks.usStatusBarGroup', 'us-focus'],
      ['stocks.usStatusBarIntervalSeconds', 1]
    ])
      await c.updateSetting(key, value);
    assert.match(c.overseas.statusItems.hk.text, /阿里巴巴/);
    assert.match(c.overseas.statusItems.us.text, /微软/);
    assert.equal(c.status.text, aText);

    // 直接修改 VS Code 设置时也要更新，而不是只覆盖设置页面保存路径。
    await h.api.workspace.getConfiguration('aShareTurnover').update('stocks.hkStatusBarMode', 'group');
    await h.api.workspace.getConfiguration('aShareTurnover').update('stocks.usStatusBarMode', 'all');
    assert.match(c.overseas.statusItems.hk.text, /腾讯控股/);
    assert.match(c.overseas.statusItems.us.text, /苹果/);
    h.setNow('2026-11-28T10:00:01+08:00');
    await c.tick();
    assert.match(c.overseas.statusItems.us.text, /微软/);
    assert.equal(c.status.text, aText);
    await Promise.resolve();
    assert.deepEqual(calls, { a: 0, overseas: 0, extended: 0, history: 0 });
  } finally {
    c.dispose();
  }
});

test('港美状态栏设置和图钉不会重绘自选或请求历史，本机回退仍同步设置页', async () => {
  const h = setup();
  const { c, calls } = h;
  const { SettingsController } = h.load('../dist/features/settings/controller.js');
  const settings = new SettingsController(h.context, { stocks: c, sources: [c] });
  h.setNow('2026-11-27T10:00:00+08:00');
  c.quotes.set('sh600000', quote('sh600000', '浦发银行', 10, 1));
  c.publish(true); // 模拟首次渲染结束；这时尚未订阅重绘事件。
  settings.open('stocks');
  const panel = h.panels[0];
  const token = panel.webview.html.match(/data-token="([a-f0-9]+)"/)[1];
  const field = (key) =>
    panel.webview.messages
      .findLast((message) => message.type === 'state')
      .groups.flatMap((group) => group.fields)
      .find((item) => item.key === key);
  let redraws = 0;
  const paint = (element) => {
    c.getTreeItem(element);
    for (const child of c.getChildren(element)) paint(child);
  };
  const viewSubscription = c.onDidChangeTreeData((event) => {
    // VS Code 收到树变更后会重新获取对应节点及其可见子节点。
    const changed = Array.isArray(event) ? event : [event];
    for (const element of changed) {
      redraws++;
      if (element == null) for (const root of c.getChildren()) paint(root);
      else paint(element);
    }
  });
  try {
    for (const [key, value] of [
      ['stocks.hkStatusBarMode', 'all'],
      ['stocks.hkStatusBarSymbol', 'hk00700'],
      ['stocks.hkStatusBarGroup', 'hk-focus'],
      ['stocks.hkStatusBarIntervalSeconds', 1],
      ['stocks.usStatusBarMode', 'all'],
      ['stocks.usStatusBarSymbol', 'usAAPL'],
      ['stocks.usStatusBarGroup', 'us-focus'],
      ['stocks.usStatusBarIntervalSeconds', 2]
    ])
      await c.updateSetting(key, value);
    await h.api.workspace.getConfiguration('aShareTurnover').update('stocks.usStatusBarMode', 'group');
    assert.equal(field('stocks.usStatusBarMode').value, 'group');
    panel.webview.receive.fire({ token, type: 'save', key: 'stocks.hkStatusBarMode', value: 'group' });
    await settings.queue;
    assert.equal(field('stocks.hkStatusBarMode').value, 'group');

    // 无法写 settings.json 时，图钉需要通知已打开的设置页读取本机回退值。
    const getConfiguration = h.api.workspace.getConfiguration;
    h.api.workspace.getConfiguration = (section) => {
      const config = getConfiguration(section);
      return {
        ...config,
        update: async (key, ...args) => {
          if (section === 'aShareTurnover' && key.startsWith('stocks.hkStatusBar'))
            throw new Error('settings.json 不可写');
          return config.update(key, ...args);
        }
      };
    };
    await c.overseas.selectStatus(c.overseas.element('hk09988'));
    assert.equal(field('stocks.hkStatusBarMode').value, 'fixed');
    assert.equal(field('stocks.hkStatusBarSymbol').value, 'hk09988');
    assert.match(c.overseas.statusItems.hk.text, /阿里巴巴/);
    assert.equal(h.store.get('stockSettingsFallback')['stocks.hkStatusBarSymbol'], 'hk09988');

    // 写入恢复后，设置页也要在清除旧回退值后读取最终配置。
    h.api.workspace.getConfiguration = getConfiguration;
    await c.overseas.selectStatus(c.overseas.element('hk00700'));
    assert.equal(field('stocks.hkStatusBarSymbol').value, 'hk00700');
    assert.equal(Object.hasOwn(h.store.get('stockSettingsFallback'), 'stocks.hkStatusBarSymbol'), false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(redraws, 0);
    assert.deepEqual(calls, { a: 0, overseas: 0, extended: 0, history: 0 });

    // 验证测试确实模拟了可触发历史查询的侧栏重绘。
    c.emitter.fire(undefined);
    assert.ok(redraws > 0);
    assert.ok(calls.history > 0);
  } finally {
    viewSubscription.dispose();
    settings.dispose();
    c.dispose();
  }
});

test('暂停和老板键同步保护三条状态栏，恢复时保持原有状态', async () => {
  const h = setup();
  const { c, calls } = h;
  try {
    await c.updateSetting('stocks.hkStatusBarMode', 'fixed');
    await c.updateSetting('stocks.usStatusBarMode', 'fixed');
    await c.togglePause();
    assert.match(c.status.text, /暂停/);
    assert.match(c.overseas.statusItems.hk.text, /暂停/);
    assert.match(c.overseas.statusItems.us.text, /暂停/);
    c.setHidden(true);
    assert.equal(c.status.visible, false);
    assert.equal(c.overseas.statusItems.hk.visible, false);
    assert.equal(c.overseas.statusItems.us.visible, false);
    c.setHidden(false);
    await Promise.resolve();
    assert.equal(c.status.visible, true);
    assert.equal(c.overseas.statusItems.hk.visible, true);
    assert.equal(c.overseas.statusItems.us.visible, true);
    assert.match(c.overseas.statusItems.hk.text, /暂停/);
    assert.match(c.overseas.statusItems.us.text, /暂停/);
    assert.deepEqual(calls, { a: 0, overseas: 0, extended: 0, history: 0 });
    await c.togglePause();
    assert.doesNotMatch(c.overseas.statusItems.hk.text, /暂停/);
    assert.doesNotMatch(c.overseas.statusItems.us.text, /暂停/);
  } finally {
    c.dispose();
  }
});

test('港美股状态栏与列表固定按钮使用同一命令，老板键期间禁止选择', async () => {
  const h = harness({
    'aShareTurnover.stocks.enabled': false,
    'aShareTurnover.stocks.symbols': ['sh600000'],
    'aShareTurnover.stocks.hkSymbols': ['hk00700', 'hk09988'],
    'aShareTurnover.stocks.usSymbols': ['usAAPL', 'usMSFT'],
    'aShareTurnover.stocks.hkStatusBarMode': 'all',
    'aShareTurnover.stocks.usStatusBarMode': 'all',
    'aShareTurnover.globalIndices.enabled': false,
    'aShareTurnover.funds.enabled': false,
    'aShareTurnover.commodities.enabled': false,
    'aShareTurnover.futures.enabled': false,
    'aShareTurnover.sectors.enabled': false,
    'aShareTurnover.reminders.enabled': false,
    'aShareTurnover.charts.commentsEnabled': false
  });
  for (const key of ['paused', 'stocksPaused', 'newsPaused', 'fundsPaused', 'commoditiesPaused', 'futuresPaused'])
    h.store.set(key, true);
  const commands = new Map();
  h.api.commands = {
    registerCommand: (id, handler) => {
      commands.set(id, handler);
      return { dispose: () => commands.delete(id) };
    },
    executeCommand: async () => {}
  };
  h.api.extensions = { getExtension: () => undefined };
  h.api.window.showInformationMessage = async () => undefined;
  let picks = 0;
  h.api.window.showQuickPick = async (items) => {
    picks++;
    return items.find((item) => item.symbol === 'usMSFT');
  };
  h.context.subscriptions = [];
  const { activate } = h.load(require.resolve('..'));
  await activate(h.context);
  const stocks = h.trees.get('welove42.aShareTurnover.marketWatch').treeDataProvider;
  try {
    const market = h.context.subscriptions.find((item) => typeof item.riskSource === 'function');
    stocks.now = () => new Date('2026-11-27T10:00:10+08:00');
    stocks.quotes.set('sh000001', {
      ...quote('sh000001', '上证指数', 3653, -2),
      timestamp: '20261127100000'
    });
    stocks.publish();
    assert.equal(market.riskSource().stale, true); // 启动时自选仍处于暂停状态。
    stocks.paused = false;
    assert.equal(market.riskSource().stale, false); // 旧总开关不屏蔽风险所需的有效指数。
    stocks.paused = true;
    const id = 'welove42.aShareTurnover.overseas.selectStatus';
    const command = stocks.overseas.statusItems.us.command;
    assert.equal(command.command, id);
    assert.deepEqual(command.arguments, ['us']);
    const manifest = require('../package.json').contributes;
    assert.ok(manifest.commands.some((item) => item.command === id));
    assert.ok(
      manifest.menus['view/item/context'].some(
        (item) => item.command === id && item.when.includes('viewItem == aShareOverseasStock')
      )
    );
    assert.ok(manifest.menus.commandPalette.some((item) => item.command === id && item.when === 'false'));
    const aText = stocks.status.text;
    await commands.get(command.command)(...command.arguments);
    assert.equal(picks, 1);
    assert.equal(h.values.get('aShareTurnover.stocks.usStatusBarSymbol'), 'usMSFT');
    assert.equal(h.values.get('aShareTurnover.stocks.usStatusBarMode'), 'fixed');
    assert.equal(stocks.status.text, aText);

    // 自选列表中的图钉传入的是股票元素，应直接固定对应股票。
    await commands.get(id)(stocks.overseas.element('hk09988'));
    assert.equal(picks, 1);
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarSymbol'), 'hk09988');
    assert.equal(h.values.get('aShareTurnover.stocks.hkStatusBarMode'), 'fixed');
    assert.equal(stocks.status.text, aText);

    await commands.get('welove42.aShareTurnover.toggleHidden')();
    assert.equal(stocks.status.visible, false);
    assert.equal(stocks.overseas.statusItems.hk.visible, false);
    assert.equal(stocks.overseas.statusItems.us.visible, false);
    await commands.get(id)('us');
    assert.equal(picks, 1);
    await commands.get('welove42.aShareTurnover.toggleHidden')();
    assert.equal(stocks.overseas.statusItems.hk.visible, true);
    assert.equal(stocks.overseas.statusItems.us.visible, true);
    assert.equal(h.values.get('aShareTurnover.stocks.enabled'), false);
  } finally {
    for (const disposable of h.context.subscriptions) disposable.dispose();
  }
});
