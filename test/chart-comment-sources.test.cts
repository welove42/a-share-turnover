const test = require('node:test');
const assert = require('node:assert/strict');
const { StockCommentProvider } = require('../dist/features/charts/comments.js');

const symbol = 'sh600105';
const now = () => Date.parse('2026-11-30T15:00:00+08:00');
const item = (source, text, time = '2026-11-30 14:00:00') => ({
  source,
  text,
  time,
  author: '股友',
  id: text
});
const source = (name, load) => ({ name, load });

test('较快的来源先展示，合并时保留不同平台、去重、排除七天前的帖子', async () => {
  const slow = Promise.withResolvers();
  const fast = Array.from({ length: 20 }, (_, i) => item('甲', '观点' + i));
  const second = [
    item('乙', '观点0'),
    item('乙', '不同看法', '2026-11-26 13:00:00'),
    item('乙', '已过期', '2026-11-23 14:59:59')
  ];
  const provider = new StockCommentProvider([source('甲', async () => fast), source('乙', () => slow.promise)], now);
  const partial = [];
  const result = provider.load(symbol, new AbortController().signal, (rows) => partial.push(rows));
  await new Promise(setImmediate);
  assert.equal(partial[0].length, 20);
  slow.resolve(second);
  const { items, unavailable } = await result;
  assert.deepEqual(unavailable, []);
  assert.equal(items.length, 20);
  assert.equal(new Set(items.map((row) => row.text)).size, 20);
  assert.equal(items.at(-1).text, '不同看法');
  assert.ok(items.every((row) => row.text !== '已过期'));
});

test('部分来源失败仍保留成功结果，区分空结果与全部失败', async () => {
  const fail = source('暂不可用', async () => {
    throw new Error('离线');
  });
  const signal = new AbortController().signal;
  for (const rows of [[], [item('可用', '测试')]]) {
    const mixed = new StockCommentProvider([fail, source('可用', async () => rows)], now);
    assert.deepEqual(await mixed.load(symbol, signal), { items: rows, unavailable: ['暂不可用'] });
  }
  await assert.rejects(new StockCommentProvider([fail], now).load(symbol, signal), /暂不可用/);
});

test('关闭弹幕时同一取消信号传给所有来源，迟到数据不能回到图表', async () => {
  const request = Promise.withResolvers();
  const abort = new AbortController();
  let updates = 0;
  const provider = new StockCommentProvider(
    ['甲', '乙'].map((name) =>
      source(name, (_, signal) => {
        assert.equal(signal, abort.signal);
        return request.promise;
      })
    ),
    now
  );
  const result = provider.load(symbol, abort.signal, () => updates++);
  abort.abort();
  request.resolve([item('甲', '迟到数据')]);
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(updates, 0);
});
