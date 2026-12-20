'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');

test('持仓数据只接受正数并清洗坏配置', () => {
  const { normalizeHoldings, holdingMetrics, signedMoney, percent } = require('../dist/features/watchlist/holdings.js');
  assert.deepEqual(
    normalizeHoldings({
      sh600519: { shares: 100, cost: 1200 },
      sz000001: { shares: 0, cost: 10 },
      bad: { shares: 2, cost: 3 },
      sz300750: { shares: 2, cost: '3' }
    }),
    { sh600519: { shares: 100, cost: 1200 } }
  );
  const metrics = holdingMetrics({ shares: 100, cost: 1200 }, { price: 1234.5, delta: 10 });
  assert.equal(metrics.marketValue, 123450);
  assert.equal(metrics.profitLoss, 3450);
  assert.ok(Math.abs(metrics.returnPct - 2.875) < 1e-9);
  assert.equal(metrics.dayProfitLoss, 1000);
  assert.equal(signedMoney(-12.3), '-12.30');
  assert.equal(percent(2.5), '+2.50%');
  assert.equal(holdingMetrics({ shares: 100, cost: 1200 }, { price: null, delta: null }), null);
});

test('持仓保存、清除及重启读取均使用独立 globalState 键', async () => {
  const { harness } = require('./vscode-mock.cts'),
    h = harness(),
    { StockHoldings, HOLDINGS_KEY } = h.load('../dist/features/watchlist/holdings.js');
  const holdings = new StockHoldings(h.context.globalState);
  await holdings.set('sh600519', { shares: 100, cost: 1200 });
  assert.deepEqual(holdings.get('sh600519'), {
    shares: 100,
    cost: 1200,
    updatedAt: holdings.get('sh600519').updatedAt
  });
  assert.equal(h.store.has(HOLDINGS_KEY), true);
  const restored = new StockHoldings(h.context.globalState);
  assert.equal(restored.get('sh600519').shares, 100);
  await restored.set('sh600519', null);
  assert.equal(restored.get('sh600519'), undefined);
});
