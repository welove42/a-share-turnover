'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { BaiduSectorCommentProvider } = require('../dist/features/sectors/baidu-comments.js');
const index = { industry: { 示例: '270100' }, concept: { 示例: 'GN2242' } };
const response = (Result) => Buffer.from(JSON.stringify({ ResultCode: 0, Result }));
const suggest = (code, other = {}) => ({ name: '示例', market: 'ab', type: 'block', exchange: 'BK', code, ...other });
const board = (code) => ({ code, finance_type: 'block', market_type: 'ab', sub_tab: 'baidu', list: [] });

test('板块先核对同名同类代码，新浪备用与东财共享匹配缓存，帖子只从板块栏目读取', async () => {
  const calls = [];
  let time = 0;
  const signal = new AbortController().signal;
  const provider = new BaiduSectorCommentProvider(
    async (address, received) => {
      assert.equal(received, signal);
      const u = new URL(address);
      if (u.pathname.endsWith('/sug')) {
        calls.push('sug');
        assert.equal(u.searchParams.get('wd'), '示例');
        return response({
          list: [
            suggest('270100'),
            suggest('GN2242'),
            suggest('US1', { market: 'us' }),
            suggest('600000', { type: 'stock' })
          ]
        });
      }
      assert.equal(u.pathname, '/vapi/v1/stocktalklist');
      assert.equal(u.searchParams.get('sub_tab'), 'baidu');
      assert.equal(u.searchParams.get('finance_type'), 'block');
      const code = u.searchParams.get('code');
      calls.push(code);
      return response(board(code));
    },
    () => time,
    index
  );
  assert.deepEqual(await provider.load('new_test', '示例', 'industry', signal), []);
  assert.deepEqual(await provider.load('BK1234', '示例', 'industry', signal), []);
  assert.deepEqual(await provider.load('gn_test', '示例', 'concept', signal), []);
  assert.equal(await provider.load('gn_test', '示例', 'industry', signal), undefined);
  assert.equal(await provider.load('BK1234', '示例概念', 'industry', signal), undefined);
  time += 60 * 60_000;
  assert.deepEqual(await provider.load('new_test', '示例', 'industry', signal), []);
  assert.deepEqual(calls, ['sug', '270100', '270100', 'sug', 'GN2242', 'sug', '270100']);
});

test('重名不明、改名、改码和外市场无板块匹配，结构错误和中途取消单独上报', async () => {
  const signal = new AbortController().signal;
  for (const rows of [
    [suggest('270100'), suggest('999900')],
    [suggest('999900')],
    [suggest('270100', { name: '示例板块' })],
    [suggest('270100', { market: 'hk' })],
    [suggest('270100', { exchange: 'SZ' })],
    [suggest('270100', { type: 'stock' })],
    []
  ]) {
    const p = new BaiduSectorCommentProvider(
      async (u) => {
        assert.match(u, /\/sug\?/);
        return response({ list: rows });
      },
      () => 0,
      index
    );
    assert.equal(await p.load('BK1234', '示例', 'industry', signal), undefined);
  }
  const c = new AbortController();
  const cancelled = new BaiduSectorCommentProvider(
    async () => {
      c.abort();
      return response({ list: [suggest('270100')] });
    },
    () => 0,
    index
  );
  await assert.rejects(cancelled.load('BK1234', '示例', 'industry', c.signal), { name: 'AbortError' });
  const invalid = new BaiduSectorCommentProvider(
    async () => response({ list: null }),
    () => 0,
    index
  );
  await assert.rejects(invalid.load('BK1234', '示例', 'industry', signal), /匹配/);
  const mistakenStock = new BaiduSectorCommentProvider(
    async (u) =>
      u.includes('/sug?')
        ? response({ list: [suggest('270100')] })
        : response({ ...board('270100'), finance_type: 'stock' }),
    () => 0,
    index
  );
  await assert.rejects(mistakenStock.load('BK1234', '示例', 'industry', signal), /原发股评/);
});
