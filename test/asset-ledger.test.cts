'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');
const { AssetLedger, LEDGER_KEY, summarizeLedger, todayBeijing } = require('../dist/features/ledger/model.js');
const { StockHoldings, HOLDINGS_KEY } = require('../dist/features/watchlist/holdings.js');
const { HOLDINGS_SYNC_KEY } = require('../dist/features/funds/sync.js');
const buy = { kind: 'stock', code: 'sh600519', id: 'b1', type: 'buy', quantity: 100, price: 10, date: '2025-01-01' };
const sell = { ...buy, type: 'sell', id: 's1', price: 12, date: '2025-01-02' };
async function setup(t, initial = [], options = {}) {
  const h = harness({
    'aShareTurnover.funds.symbols': ['110020'],
    'aShareTurnover.sync.fundHoldings': options.sync !== false
  });
  const ctx = h.context,
    store = h.store;
  store.set(LEDGER_KEY, initial);
  if (options.positions) store.set('fundHoldings', options.positions);
  if (options.stock) store.set(HOLDINGS_KEY, options.stock);
  const { FundsController } = h.load('../dist/features/funds/controller.js');
  const funds = new FundsController(ctx);
  h.api.window.showWarningMessage = async (_text, _options, value) => value;
  h.api.window.showInformationMessage = async () => {};
  const { AssetLedgerController } = h.load('../dist/features/assets/controller.js');
  const changed = new h.api.EventEmitter();
  const stocks = {
    config: { symbols: [buy.code] },
    holdings: new StockHoldings(ctx.globalState),
    quotes: new Map(),
    holdingQuote(code) {
      return this.quotes.get(code);
    },
    onDidChangeTreeData: changed.event,
    publish() {
      changed.fire(undefined);
    }
  };
  const ledger = new AssetLedger(ctx.globalState);
  const c = new AssetLedgerController(ctx, { stocks, funds, ledger });
  await c.ready;
  t.after(() => {
    c.dispose();
    funds.dispose();
  });
  const request = (action, extra = {}) => c.receive({ token: c.token, revision: ledger.revision, action, ...extra });
  await c.show();
  await request('ready');
  const web = h.panels[0].webview;
  const latest = () => web.messages.filter((m) => m.type === 'state').at(-1);
  const errors = () => web.messages.filter((m) => m.type === 'error').map((m) => m.message);
  return { h, c, ledger, funds, stocks, store, latest, web, request, errors };
}
test('保存前检查全部流水，非法编辑、删掉必要买入及库存不足不会破坏原始数据', async () => {
  const h = harness(),
    ledger = new AssetLedger(h.context.globalState);
  await ledger.replace([buy, sell]);
  for (const op of [
    () => ledger.edit({ ...buy, price: 0 }),
    () => ledger.edit({ ...buy, quantity: -1 }),
    () => ledger.edit({ ...sell, quantity: 101 }),
    () => ledger.remove(buy.id),
    () => ledger.replace([buy, buy])
  ]) {
    await assert.rejects(op());
    assert.deepEqual(ledger.all(), [buy, sell]);
    assert.deepEqual(h.store.get(LEDGER_KEY), [buy, sell]);
  }
});
test('清仓即使无行情，已实现、分红和费用仍进入总盈亏，未清仓缺价保留未知', () => {
  const dividend = {
    kind: 'stock',
    code: buy.code,
    id: 'div',
    date: sell.date,
    type: 'dividend',
    quantity: 0,
    amount: 8
  };
  const [r] = summarizeLedger([buy, { ...sell, fee: 3 }, dividend]);
  assert.equal(r.marketValue, 0);
  assert.equal(r.unrealizedPnl, 0);
  assert.equal(r.totalPnl, 205);
  assert.equal(summarizeLedger([buy])[0].totalPnl, null);
});
test('并发写入按完成顺序校验，失败交易不能被后续保存带回', async () => {
  const h = harness(),
    state = h.context.globalState,
    old = state.update;
  let fail = true;
  state.update = async (...args) => {
    if (fail) {
      fail = false;
      throw Error('disk');
    }
    return old(...args);
  };
  const ledger = new AssetLedger(state);
  const first = ledger.add(buy),
    second = ledger.add(sell);
  await assert.rejects(first, /disk/);
  await assert.rejects(second, /超过持仓/);
  assert.equal(ledger.all().length, 0);
  await ledger.add(buy);
  assert.deepEqual(
    ledger.all().map((r) => r.id),
    ['b1']
  );
});
test('独立账本面板复用、拒绝伪造消息、编辑和删除前校验、老板键关闭', async (t) => {
  const s = await setup(t, [buy, sell]);
  assert.equal(s.latest().rows[0].totalPnl, 200);
  assert.match(s.web.html, /asset-ledger.js/);
  assert.match(s.web.html, /default-src 'none'/);
  assert.doesNotMatch(s.web.html, /sh600519/);
  await s.c.showHistory();
  assert.equal(s.h.panels.length, 1);
  assert.equal(s.latest().intent, 'history');
  await s.request('delete', { token: 'invalid', id: 's1' });
  assert.equal(s.ledger.all().length, 2);
  await s.request('delete', { id: 'b1' });
  assert.match(s.errors().at(-1), /超过持仓/);
  await s.request('save', { data: { ...buy, key: 'stock:' + buy.code, note: '', price: 0 } });
  assert.match(s.errors().at(-1), /数量和价格/);
  assert.equal(s.ledger.all().length, 2);
  await s.request('delete', { id: 's1' });
  assert.equal(s.stocks.holdings.get(buy.code).shares, 100);
  s.c.setHidden(true);
  assert.equal(s.h.panels[0].disposed, true);
  await s.request('delete', { id: 'b1' });
  assert.equal(s.ledger.all().length, 1);
});
test('侧栏修改、清除及账本交易双向更新，不捏造卖出收益或删除历史，旧表单不能覆盖新流水', async (t) => {
  const s = await setup(t, [buy]);
  const rev = s.ledger.revision;
  await s.stocks.holdings.set(buy.code, { shares: 500, cost: 9 });
  await s.request('save', { revision: rev, data: { ...buy, key: 'stock:' + buy.code, note: '' } });
  assert.match(s.errors().at(-1), /已更新/);
  const [r] = summarizeLedger(s.ledger.all());
  assert.equal(r.quantity, 500);
  assert.equal(r.averageCost, 9);
  assert.equal(s.ledger.all()[1].type, 'adjust');
  await s.request('save', {
    data: { key: 'stock:' + buy.code, note: '', date: todayBeijing(), quantity: 100, price: 12, type: 'sell' }
  });
  assert.equal(s.stocks.holdings.get(buy.code).shares, 400);
  await s.stocks.holdings.set(buy.code, null);
  const [after] = summarizeLedger(s.ledger.all());
  assert.equal(after.quantity, 0);
  assert.equal(after.totalPnl, 300);
  assert.equal(s.ledger.all().length, 4);
  assert.equal(s.stocks.holdings.get(buy.code), undefined);
});
test('基金手动修改和同步余额进入流水，重复同步不追加，云端删除仅校正余额', async (t) => {
  const s = await setup(t, [], { positions: { '110020': { shares: 10, cost: 8 } } });
  assert.equal(s.ledger.all().length, 1);
  await s.funds.saveHolding('110020', { shares: 40, cost: 50 });
  assert.equal(s.ledger.all().length, 2);
  const push = async (position, at) => {
    s.store.set(HOLDINGS_SYNC_KEY, { version: 1, records: { '110020': { position, id: 'other', at } } });
    await s.c.reconcileFunds();
    await s.c.reconcileFunds();
  };
  await push({ shares: 88, cost: 77 }, Date.now() + 100000);
  let rows = s.ledger.all();
  assert.equal(rows.length, 3);
  assert.equal(summarizeLedger(rows)[0].costBasis, 77);
  await push(null, Date.now() + 200000);
  rows = s.ledger.all();
  assert.equal(rows.length, 4);
  assert.equal(summarizeLedger(rows)[0].quantity, 0);
  assert.equal(summarizeLedger(rows)[0].realizedPnl, 0);
  assert.doesNotMatch(JSON.stringify(s.store.get(HOLDINGS_SYNC_KEY)), /note|transaction|adjust/);
});
test('关闭基金同步后云端副本不能改写账本，交易只更新本机余额', async (t) => {
  const s = await setup(t, [], { sync: false });
  const remote = {
    version: 1,
    records: { '110020': { position: { shares: 8, cost: 10 }, id: 'other', at: Date.now() } }
  };
  s.store.set(HOLDINGS_SYNC_KEY, remote);
  await s.c.reconcileFunds();
  assert.equal(s.ledger.all().length, 0);
  await s.request('save', {
    data: { key: 'fund:110020', note: '', type: 'buy', quantity: 12, price: 2, date: todayBeijing() }
  });
  assert.deepEqual(s.funds.holdings['110020'], { shares: 12, cost: 24 });
  assert.deepEqual(s.store.get(HOLDINGS_SYNC_KEY), remote);
});
test('持仓副本写入失败可在重启后恢复，不重复写入原交易', async (t) => {
  const s = await setup(t);
  const old = s.h.context.globalState.update;
  s.h.context.globalState.update = async (key, value) => {
    if (key === HOLDINGS_KEY) throw Error('disk');
    return old(key, value);
  };
  await s.request('save', {
    data: { key: 'stock:' + buy.code, note: '', type: 'buy', quantity: 100, price: 9, date: todayBeijing() }
  });
  assert.match(s.errors().at(-1), /账本已保存/);
  assert.equal(s.stocks.holdings.get(buy.code), undefined);
  const recovered = await setup(t, s.store.get(LEDGER_KEY));
  assert.equal(recovered.stocks.holdings.get(buy.code).shares, 100);
  assert.deepEqual(recovered.ledger.pendingMirrors(), []);
  assert.equal(recovered.ledger.all().length, 1);
});

test('其他窗口已经更新账本时，旧窗口不能覆盖新数据', async () => {
  const h = harness();
  const a = new AssetLedger(h.context.globalState),
    b = new AssetLedger(h.context.globalState);
  await a.add(buy);
  await assert.rejects(b.add({ ...buy, id: 'another' }), /其他窗口/);
  assert.deepEqual(
    h.store.get(LEDGER_KEY).map((r) => r.id),
    ['b1']
  );
});
test('导入先校验和确认，再同步替换，移除遗漏资产并保留其他本机功能', async (t) => {
  const s = await setup(t, [buy], { positions: { '110020': { shares: 100, cost: 90 } } });
  const before = s.ledger.all();
  s.h.api.window.showOpenDialog = async () => ['ledger.json'];
  let imported = [];
  s.h.api.workspace.fs = {
    readFile: async () => new TextEncoder().encode(JSON.stringify({ version: 1, transactions: imported }))
  };
  imported = [sell];
  await s.c.importJSON();
  assert.deepEqual(s.ledger.all(), before);
  imported = [{ ...buy, quantity: 3, price: 20 }];
  s.h.api.window.showWarningMessage = async () => undefined;
  await s.c.importJSON();
  assert.deepEqual(s.ledger.all(), before);
  s.h.api.window.showWarningMessage = async (_text, _options, label) => label;
  await s.c.importJSON();
  assert.deepEqual(s.ledger.all(), imported);
  assert.equal(s.stocks.holdings.get(buy.code).shares, 3);
  assert.equal(s.funds.holdings['110020'], undefined);
  assert.equal(s.store.get(HOLDINGS_SYNC_KEY).records['110020'].position, null);
  await s.c.reconcileFunds();
  assert.deepEqual(s.ledger.all(), imported);
});
test('刷新复用本机报价，不重发未改变的流水，编辑合法值可同步回侧栏', async (t) => {
  const s = await setup(t, [buy]);
  assert.equal(s.latest().rows[0].marketValue, null);
  s.stocks.quotes.set(buy.code, { price: 12, date: todayBeijing(), name: '模拟股票' });
  await s.request('refresh');
  assert.equal(s.latest().history, undefined);
  assert.equal(s.latest().rows[0].marketValue, 1200);
  await s.request('save', { data: { ...buy, key: 'stock:' + buy.code, price: 8, note: '修正成本' } });
  assert.equal(s.stocks.holdings.get(buy.code).cost, 8);
  assert.equal(s.latest().rows[0].unrealizedPnl, 400);
  assert.equal(s.latest().history[0].note, '修正成本');
  assert.equal(s.ledger.all().length, 1);
});
