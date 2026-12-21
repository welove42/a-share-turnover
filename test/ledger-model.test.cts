'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AssetLedger,
  LEDGER_KEY,
  normalizeTransactions,
  migrateLegacyHoldings,
  summarizeAsset,
  summarizeLedger
} = require('../dist/features/ledger/model.js');
const { harness } = require('./vscode-mock.cts');

const buy = (id, date, quantity, price, extra = {}) => ({
  id,
  kind: 'stock',
  code: 'sh600519',
  type: 'buy',
  date,
  quantity,
  price,
  ...extra
});
const sell = (id, date, quantity, price, extra = {}) => ({
  id,
  kind: 'stock',
  code: 'sh600519',
  type: 'sell',
  date,
  quantity,
  price,
  ...extra
});

test('平均成本法支持多次买入、部分卖出、费用、分红和已实现盈亏', () => {
  const rows = [
    buy('b1', '2026-01-02', 100, 10, { fee: 2 }),
    buy('b2', '2026-01-03', 50, 12, { fee: 1 }),
    sell('s1', '2026-01-04', 60, 15, { fee: 3 }),
    { id: 'd1', kind: 'stock', code: 'sh600519', type: 'dividend', date: '2026-01-05', quantity: 0, amount: 50 },
    { id: 'f1', kind: 'stock', code: 'sh600519', type: 'fee', date: '2026-01-06', quantity: 0, amount: 10 }
  ];
  const result = summarizeAsset(rows, { price: 14 });
  assert.equal(result.quantity, 90);
  assert.equal(result.costBasis, 961.8);
  assert.equal(result.averageCost, 961.8 / 90);
  assert.equal(result.marketValue, 1260);
  assert.ok(Math.abs(result.unrealizedPnl - 298.2) < 1e-9);
  assert.ok(Math.abs(result.realizedPnl - 245.8) < 1e-9);
  assert.equal(result.dividends, 50);
  assert.equal(result.fees, 16);
  assert.equal(result.totalPnl, 594);
  assert.equal(result.transactionCount, 5);
});

test('卖出超过持仓会失败，清仓后成本归零且已实现盈亏保留', () => {
  const rows = [buy('b1', '2026-01-01', 10, 10), sell('s1', '2026-01-02', 10, 12)];
  const result = summarizeAsset(rows, { price: 12 });
  assert.equal(result.quantity, 0);
  assert.equal(result.costBasis, 0);
  assert.equal(result.averageCost, null);
  assert.equal(result.marketValue, 0);
  assert.equal(result.unrealizedPnl, 0);
  assert.equal(result.realizedPnl, 20);
  assert.equal(result.totalPnl, 20);
  assert.throws(() => summarizeAsset([...rows, sell('s2', '2026-01-03', 1, 12)]), /卖出数量超过持仓/);
});

test('账本按日期和交易ID稳定排序，混合资产按类型和代码分组', () => {
  const rows = [
    buy('z', '2026-01-03', 1, 10),
    { id: 'fund-buy', kind: 'fund', code: '110020', type: 'buy', date: '2026-01-01', quantity: 100, price: 1.5 },
    buy('a', '2026-01-02', 1, 11),
    buy('a', '2026-01-02', 9, 11),
    { id: 'fund-div', kind: 'fund', code: '110020', type: 'dividend', date: '2026-01-02', quantity: 0, amount: 10 }
  ];
  const normalized = normalizeTransactions({ version: 1, transactions: rows });
  assert.deepEqual(
    normalized.map((item) => item.id),
    ['fund-buy', 'a', 'fund-div', 'z']
  );
  assert.deepEqual(
    normalizeTransactions([
      buy('newer', '2026-01-02', 1, 11, { createdAt: 2 }),
      buy('legacy', '2026-01-02', 1, 11)
    ]).map((item) => item.id),
    ['legacy', 'newer']
  );
  assert.equal(normalized.filter((item) => item.id === 'a').length, 1);
  const summaries = summarizeLedger(normalized, { 'stock:sh600519': { price: 12 }, 'fund:110020': { price: 1.6 } });
  assert.equal(summaries.length, 2);
  assert.equal(summaries.find((item) => item.kind === 'fund').dividends, 10);
  assert.equal(summaries.find((item) => item.kind === 'stock').quantity, 2);
});

test('旧股票和基金平均成本迁移为一次开仓买入', () => {
  const rows = migrateLegacyHoldings(
    { sh600519: { shares: 100, cost: 1200 }, bad: { shares: 1, cost: 1 }, sz000001: { shares: 0, cost: 10 } },
    { '110020': { shares: 200, cost: 300 }, '000198': { shares: 0, cost: 1 } },
    '2026-01-01'
  );
  assert.deepEqual(
    rows.map((item) => [item.kind, item.code, item.quantity, item.price]),
    [
      ['fund', '110020', 200, 1.5],
      ['stock', 'sh600519', 100, 1200]
    ]
  );
  assert.throws(() => migrateLegacyHoldings({}, {}, '2026-02-30'), /迁移日期无效/);
  assert.throws(() => migrateLegacyHoldings({ sh600519: { shares: 1e13, cost: 1 } }, {}), /账本交易数量无效/);
});

test('导入导出、坏数据清洗和导入失败原子性', async () => {
  const h = harness();
  const ledger = new AssetLedger(h.context.globalState);
  await ledger.add(buy('b1', '2026-01-01', 10, 10));
  const exported = ledger.exportJSON();
  assert.deepEqual(
    AssetLedger.parseJSON(exported).map((item) => item.id),
    ['b1']
  );
  assert.throws(() => AssetLedger.parseJSON('{"version": 2, "transactions": []}'), /版本不受支持/);
  assert.throws(() => AssetLedger.parseJSON('{bad'), /JSON 格式无效/);
  await assert.rejects(ledger.add(sell('bad', '2026-01-02', 11, 10)), /卖出数量超过持仓/);
  assert.deepEqual(
    ledger.all().map((item) => item.id),
    ['b1']
  );
  await assert.rejects(
    ledger.replace({ version: 1, transactions: [buy('b2', '2026-01-03', 5, 8), { bad: true }] }),
    /资产类型/
  );
  assert.deepEqual(
    ledger.all().map((item) => item.id),
    ['b1']
  );
  assert.ok(h.store.has(LEDGER_KEY));
});

test('导入无创建序号后，同日新增交易仍按导入交易先计算', async () => {
  const h = harness();
  const ledger = new AssetLedger(h.context.globalState);
  await ledger.replace({ version: 1, transactions: [buy('zzzz', '2026-01-01', 100, 10)] });
  await ledger.add(sell('same-day-sell', '2026-01-01', 1, 11));
  const summary = summarizeLedger(ledger.all())[0];
  assert.equal(summary.quantity, 99);
  assert.equal(summary.realizedPnl, 1);
});

test('导入的创建序号会推进新增交易序列', async () => {
  const h = harness();
  const ledger = new AssetLedger(h.context.globalState);
  const importedCreatedAt = Date.now() + 100000;
  await ledger.replace({
    version: 1,
    transactions: [buy('imported', '2026-01-01', 1, 10, { createdAt: importedCreatedAt })]
  });
  const added = await ledger.add(buy('added', '2026-01-02', 1, 11));
  assert.ok(added.createdAt > importedCreatedAt);
});

test('交易和事件字段校验边界', () => {
  const invalid = [
    buy('bad date', '2026-02-30', 1, 1),
    buy('zero', '2026-01-01', 0, 1),
    buy('negative', '2026-01-01', 1, -1),
    { id: 'd', kind: 'fund', code: '110020', type: 'dividend', date: '2026-01-01', quantity: 1, amount: 1 },
    { id: 'fee', kind: 'fund', code: '110020', type: 'fee', date: '2026-01-01', quantity: 0, amount: 0 },
    {
      id: 'currency',
      kind: 'fund',
      code: '110020',
      type: 'buy',
      date: '2026-01-01',
      quantity: 1,
      price: 1,
      currency: '人民币'
    },
    { ...buy('dividend-fee', '2026-01-01', 1, 1), type: 'dividend', quantity: 0, amount: 1, fee: 1 },
    { ...buy('dividend-price', '2026-01-01', 1, 1), type: 'dividend', quantity: 0, amount: 1, price: 1 }
  ];
  for (const item of invalid)
    assert.throws(() => AssetLedger.parseJSON(JSON.stringify({ version: 1, transactions: [item] })));
});

test('同一资产混用多个币种会拒绝导入', () => {
  assert.throws(
    () =>
      AssetLedger.parseJSON(
        JSON.stringify({
          version: 1,
          transactions: [buy('cny', '2026-01-01', 1, 10), buy('usd', '2026-01-02', 1, 10, { currency: 'USD' })]
        })
      ),
    /不能混用多个币种/
  );
});

test('导入拒绝重复 ID、未来日期和超额卖出，避免部分替换账本', () => {
  const valid = buy('same', '2026-01-01', 1, 10);
  assert.throws(() => AssetLedger.parseJSON(JSON.stringify({ version: 1, transactions: [valid, valid] })), /ID 重复/);
  assert.throws(
    () => AssetLedger.parseJSON(JSON.stringify({ version: 1, transactions: [buy('future', '2099-01-01', 1, 10)] })),
    /未来/
  );
  assert.throws(
    () =>
      AssetLedger.parseJSON(
        JSON.stringify({
          version: 1,
          transactions: [buy('buy', '2026-01-01', 1, 10), sell('sell', '2026-01-02', 2, 10)]
        })
      ),
    /超过持仓/
  );
});

test('持久化失败会抛错并回滚内存状态，下一次写入仍可重试', async () => {
  const store = new Map();
  let fail = true;
  const state = {
    get(key, fallback) {
      return store.has(key) ? store.get(key) : fallback;
    },
    async update(key, value) {
      if (fail) {
        fail = false;
        throw new Error('模拟存储失败');
      }
      store.set(key, value);
    }
  };
  const ledger = new AssetLedger(state);
  await assert.rejects(ledger.add(buy('retry', '2026-01-01', 1, 10)), /模拟存储失败/);
  assert.deepEqual(ledger.all(), []);
  await ledger.add(buy('retry', '2026-01-01', 1, 10));
  assert.deepEqual(
    ledger.all().map((item) => item.id),
    ['retry']
  );
  assert.equal(store.get(LEDGER_KEY).length, 1);
});
