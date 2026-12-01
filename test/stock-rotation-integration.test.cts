'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');

test('底部轮播与默认行情图打开同一只股票，关闭后恢复固定选择', async () => {
  const h = harness({
    'aShareTurnover.stocks.symbols': ['sh600000', 'sh600519'],
    'aShareTurnover.stocks.statusBarSymbol': 'sh000001',
    'aShareTurnover.stocks.statusBarRotation': 'off',
    'aShareTurnover.stocks.statusBarRotationIntervalSeconds': 1,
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
  h.context.subscriptions = [];
  const { activate } = h.load(require.resolve('..'));
  const api = await activate(h.context);
  const stocks = h.trees.get('welove42.aShareTurnover.marketWatch').treeDataProvider;
  const chartCommand = require('../package.json').contributes.commands.find(
    (item) => item.title === 'A股自选股：查看详细行情图表'
  ).command;
  let now = new Date('2026-12-01T18:00:00+08:00').getTime();
  stocks.now = () => new Date(now);
  try {
    assert.equal(api.getSelectedSymbol(), 'sh000001');
    await h.api.workspace.getConfiguration('aShareTurnover').update('stocks.statusBarRotation', 'all');
    assert.equal(api.getSelectedSymbol(), 'sh600000');
    assert.match(stocks.status.text, /\[sh600000\]/);
    await commands.get(chartCommand)();
    assert.equal(api.getChartState('sh600000').symbol, 'sh600000');

    now += 1000;
    await stocks.tick();
    assert.equal(api.getSelectedSymbol(), 'sh600519');
    assert.match(stocks.status.text, /\[sh600519\]/);
    await commands.get(chartCommand)();
    assert.equal(api.getChartState('sh600519').symbol, 'sh600519');
    assert.equal(api.getChartState('sh600000'), undefined);

    assert.equal(h.values.get('aShareTurnover.stocks.statusBarSymbol'), 'sh000001');
    await h.api.workspace.getConfiguration('aShareTurnover').update('stocks.statusBarRotation', 'off');
    assert.equal(api.getSelectedSymbol(), 'sh000001');
    assert.match(stocks.status.text, /上证指数/);
    await commands.get(chartCommand)();
    assert.equal(api.getChartState('sh000001').symbol, 'sh000001');
  } finally {
    for (const disposable of h.context.subscriptions) disposable.dispose();
  }
});
