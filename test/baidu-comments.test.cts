'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBaiduComments } = require('../dist/features/charts/baidu-comments.js');

const code = '600519';
const symbol = 'sh' + code;
const row = {
  comment_id: '1133923843690697509',
  publish_time: '1796027449',
  is_forgery: 0,
  parent_id: '0',
  author: { name: '股友甲' },
  provider: 'FinScope',
  real_loc: '',
  third_url: '',
  loc: '',
  extcom: { comment: null },
  content: {
    items: [
      { type: 'text', data: '今天' },
      { type: 'text', data: '的成交如何？' }
    ]
  }
};
const board = { code, market_type: 'ab', finance_type: 'stock', sub_tab: 'baidu' };
const response = (list, overrides = {}) =>
  Buffer.from(JSON.stringify({ ResultCode: 0, Result: { ...board, list, ...overrides } }));

test('百度原发栏目只返回本股无配图的完整短评，保留长整型 ID 和北京时间', async () => {
  const signal = new AbortController().signal;
  const list = [
    row,
    row,
    ...[
      { provider: '雪球', third_url: 'https://www.xueqiu.com/baidu/123/456' },
      { provider: '东方财富' },
      { provider: 'FinScope', real_loc: 'https://example.com' },
      { loc: 'https://example.com' },
      {
        content: {
          items: [
            { type: 'text', data: '看图' },
            { type: 'image', data: {} }
          ]
        }
      },
      { content: { ...row.content, images: ['x'] } },
      { content: { items: [{ type: 'text', data: '讨论内容...' }] } },
      { content: { items: [{ type: 'text', data: '长'.repeat(61) }] } },
      { is_forgery: 1 },
      { extcom: { comment: {} } },
      { parent_id: '123' },
      { publish_time: 'invalid' }
    ].map((patch, i) => ({ ...row, comment_id: String(110 + i), ...patch }))
  ];
  const result = await loadBaiduComments(symbol, signal, async (url, received, headers) => {
    assert.equal(received, signal);
    const endpoint = new URL(url);
    assert.equal(endpoint.host, 'finance.pae.baidu.com');
    assert.equal(endpoint.pathname, '/vapi/v1/stocktalklist');
    assert.equal(endpoint.searchParams.get('code'), code);
    assert.equal(endpoint.searchParams.get('sub_tab'), 'baidu');
    assert.equal(headers.Referer, 'https://finance.baidu.com/stock/ab-' + code);
    return response(list);
  });
  assert.deepEqual(result, [
    {
      id: 'baidu:' + row.comment_id,
      text: '今天的成交如何？',
      author: '股友甲',
      source: '百度股市通',
      time: '2026-11-30 16:30:49'
    }
  ]);
});

test('百度返回其他股票、其他栏目或错误页面时上报不可用，取消后不解析或请求', async () => {
  const c = new AbortController();
  for (const overrides of [
    { code: '600000' },
    { market_type: 'us' },
    { finance_type: 'index' },
    { sub_tab: 'all' },
    { list: null }
  ]) {
    await assert.rejects(loadBaiduComments(symbol, c.signal, async () => response([], overrides)));
  }
  await assert.rejects(loadBaiduComments(symbol, c.signal, async () => Buffer.from('<html>暂不可用</html>')));
  assert.deepEqual(await loadBaiduComments(symbol, c.signal, async () => response([])), []);
  await assert.rejects(
    loadBaiduComments(symbol, c.signal, async () => {
      c.abort();
      return response([row]);
    }),
    { name: 'AbortError' }
  );
  await assert.rejects(
    loadBaiduComments(symbol, c.signal, () => assert.fail('aborted')),
    { name: 'AbortError' }
  );
});
